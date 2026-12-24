// ==UserScript==
// @name         邀请助手
// @name:en      Guild Invite Assistant
// @namespace    https://github.com/LaYuDr/mwi-guild-invite-tracker
// @version      0.6.13
// @updateURL    https://github.com/LaYuDr/mwi-guild-invite-tracker/releases/latest/download/mwi-guild-invite-tracker.user.js
// @downloadURL  https://github.com/LaYuDr/mwi-guild-invite-tracker/releases/latest/download/mwi-guild-invite-tracker.user.js
// @description  银河奶牛邀请助手：保存人物资料、公会状态和邀请结果，整理本地招募记录。
// @description:en Guild recruitment helper for saved profiles, guild status, and native invitation results.
// @match        https://www.milkywayidle.com/*
// @match        https://www.milkywayidlecn.com/*
// @run-at       document-start
// @grant        GM_addElement
// @grant        unsafeWindow
// @license      MIT
// ==/UserScript==


// ---- src/runtime/config.js ----
(function initConfig(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});

  app.config = Object.freeze({
    appId: "mwi-guild-invite-tracker",
    version: "0.6.13",
    schemaVersion: 3,
    databaseName: "mwi-guild-invite-tracker",
    databaseVersion: 2,
    bridgeMarker: "__MWI_GUILD_INVITE_TRACKER_BRIDGE_V1__",
    bridgeEvent: "mwi-git:protocol:v1",
    bridgeRequestEvent: "mwi-git:request:v1",
    bridgeResponseEvent: "mwi-git:response:v1",
    uiPrefix: "mwi-git",
    settingsKey: "mwi-git:settings:v1",
    lastIdentityKey: "mwi-git:last-identity:v1",
    profileTimeoutMs: 15_000,
    leaderboardTimeoutMs: 15_000,
    inviteTimeoutMs: 15_000,
    duplicateWindowMs: 1_250,
    engagementWindowMs: 7 * 24 * 60 * 60 * 1000,
    maxImportBytes: 100 * 1024 * 1024,
    officialSocketHostPattern: /^api(?:-test)?\.milkywayidle(?:cn)?\.com$/i,
    observedTypes: Object.freeze([
      "init_character_data",
      "get_leaderboard",
      "leaderboard_updated",
      "view_profile",
      "profile_shared",
      "send_guild_invite",
      "info",
      "error",
      "guild_characters_updated",
      "chat_message_received",
      "chat_message_updated"
    ])
  });
})(globalThis);

// ---- src/core.js ----
(function initCore(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});

  const OUTCOMES = new Set([
    "pending",
    "sent",
    "already_in_guild",
    "already_invited",
    "guild_full",
    "mode_mismatch",
    "not_found",
    "blocked",
    "rate_limited",
    "timeout",
    "ambiguous",
    "unknown_error"
  ]);

  const ACTIVITY_STATES = new Set(["work", "offline", "none"]);
  const ENGAGEMENT_STATES = new Set(["online", "offline"]);
  const PROFILE_METRIC_KEYS = Object.freeze([
    "totalLevel",
    "totalExperience",
    "combatLevel",
    "achievementsCompleted",
    "totalTaskPoints",
    "labyrinthPoints",
    "labyrinthHighestFloor",
    "labyrinthHighestFloorRooms",
    "collectionPoints",
    "bestiaryPoints",
    "famePoints"
  ]);

  const ERROR_OUTCOME = Object.freeze({
    "errorNotification.characterNameNotFound": "not_found",
    "errorNotification.characterAlreadyInGuild": "already_in_guild",
    "errorNotification.characterAlreadyInvited": "already_invited",
    "errorNotification.guildIsFull": "guild_full",
    "errorNotification.guildTypeMismatch": "mode_mismatch",
    "errorNotification.characterBlockError": "blocked",
    "errorNotification.requestSpamProtection": "rate_limited"
  });

  function normalizeName(value) {
    return typeof value === "string" ? value.trim().normalize("NFKC").toLocaleLowerCase() : "";
  }

  function safeString(value, fallback = "") {
    return typeof value === "string" ? value : fallback;
  }

  function nullableNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function isoNow(clock) {
    return new Date(clock ? clock() : Date.now()).toISOString();
  }

  function uuid(randomUUID) {
    if (typeof randomUUID === "function") return randomUUID();
    if (root.crypto && typeof root.crypto.randomUUID === "function") return root.crypto.randomUUID();
    return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function playerKey(characterId, name) {
    const id = nullableNumber(characterId);
    return id === null ? `name:${normalizeName(name)}` : `character:${id}`;
  }

  function guildSnapshot(profile, observedAt) {
    const guildId = nullableNumber(profile && profile.guildId);
    const guildName = safeString(profile && profile.guildName).trim() || null;
    const guildRole = safeString(profile && profile.guildRole).trim() || null;
    const joined = guildId !== null || Boolean(guildName) || Boolean(guildRole);
    return {
      state: joined ? "joined" : "none",
      guildId,
      guildName,
      guildRole,
      observedAt,
      certainty: "profile"
    };
  }

  function activitySnapshot(profile, observedAt) {
    const state = ACTIVITY_STATES.has(profile?.activityState) ? profile.activityState : "none";
    return {
      state,
      observedAt,
      certainty: "profile"
    };
  }

  function activityStateForObservation(event) {
    return ACTIVITY_STATES.has(event?.activitySnapshot?.state) ? event.activitySnapshot.state : "unrecorded";
  }

  function observationIndicatesOnline(event) {
    return event?.source === "chat" || activityStateForObservation(event) === "work" || event?.presenceSnapshot?.state === "online";
  }

  function mergeAliases(existing, incoming, currentName) {
    const aliases = new Map();
    for (const value of [...(existing || []), ...(incoming || [])]) {
      if (!value || normalizeName(value) === normalizeName(currentName)) continue;
      aliases.set(normalizeName(value), value);
    }
    return [...aliases.values()];
  }

  function laterIso(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return Date.parse(a) >= Date.parse(b) ? a : b;
  }

  function mergePlayer(existing, incoming) {
    if (!existing) return { ...incoming, nameAliases: [...(incoming.nameAliases || [])] };
    const existingLatest = existing.latestGuild && existing.latestGuild.observedAt;
    const incomingLatest = incoming.latestGuild && incoming.latestGuild.observedAt;
    const useIncomingGuild = incomingLatest && (!existingLatest || Date.parse(incomingLatest) >= Date.parse(existingLatest));
    const currentName = incoming.currentName || existing.currentName;
    const aliases = mergeAliases(
      [...(existing.nameAliases || []), existing.currentName],
      [...(incoming.nameAliases || []), incoming.currentName],
      currentName
    );
    return {
      ...existing,
      ...incoming,
      playerKey: incoming.characterId != null ? playerKey(incoming.characterId, currentName) : existing.playerKey,
      characterId: incoming.characterId != null ? nullableNumber(incoming.characterId) : existing.characterId,
      currentName,
      normalizedName: normalizeName(currentName),
      nameAliases: aliases,
      firstSeenAt:
        Date.parse(existing.firstSeenAt) <= Date.parse(incoming.firstSeenAt)
          ? existing.firstSeenAt
          : incoming.firstSeenAt,
      lastSeenAt: laterIso(existing.lastSeenAt, incoming.lastSeenAt),
      lastViewedAt: laterIso(existing.lastViewedAt, incoming.lastViewedAt),
      profileNotFoundAt: laterIso(existing.profileNotFoundAt, incoming.profileNotFoundAt),
      systemAnnouncementSeenAt: laterIso(existing.systemAnnouncementSeenAt, incoming.systemAnnouncementSeenAt),
      lastInvitedAt: laterIso(existing.lastInvitedAt, incoming.lastInvitedAt),
      lastLeaderboardSeenAt: laterIso(existing.lastLeaderboardSeenAt, incoming.lastLeaderboardSeenAt),
      lastLeaderboardSource: incoming.lastLeaderboardSource && (!existing.lastLeaderboardSource ||
        Date.parse(incoming.lastLeaderboardSource.capturedAt) >= Date.parse(existing.lastLeaderboardSource.capturedAt))
        ? incoming.lastLeaderboardSource : existing.lastLeaderboardSource,
      ironCowLeaderboardSeenAt: laterIso(existing.ironCowLeaderboardSeenAt, incoming.ironCowLeaderboardSeenAt),
      ironCowChatSeenAt: laterIso(existing.ironCowChatSeenAt, incoming.ironCowChatSeenAt),
      standardLeaderboardSeenAt: laterIso(existing.standardLeaderboardSeenAt, incoming.standardLeaderboardSeenAt),
      socialSnapshot: incoming.socialSnapshot && (!existing.socialSnapshot ||
        Date.parse(incoming.socialSnapshot.observedAt) >= Date.parse(existing.socialSnapshot.observedAt))
        ? incoming.socialSnapshot : existing.socialSnapshot,
      latestGuild: useIncomingGuild ? incoming.latestGuild : existing.latestGuild
    };
  }

  function playerFromProfile(profile, viewedAt) {
    const name = safeString(profile && profile.name).trim();
    const characterId = nullableNumber(profile && profile.characterId);
    return {
      playerKey: playerKey(characterId, name),
      characterId,
      currentName: name,
      normalizedName: normalizeName(name),
      nameAliases: [],
      firstSeenAt: viewedAt,
      lastSeenAt: viewedAt,
      latestGuild: guildSnapshot(profile, viewedAt),
      lastViewedAt: viewedAt,
      lastInvitedAt: null
    };
  }

  function playerFromLeaderboard(entry, capturedAt) {
    const currentName = safeString(entry && entry.name).trim();
    const characterId = nullableNumber(entry && entry.characterId);
    return {
      playerKey: playerKey(characterId, currentName),
      characterId,
      currentName,
      normalizedName: normalizeName(currentName),
      nameAliases: [],
      firstSeenAt: capturedAt,
      lastSeenAt: capturedAt,
      latestGuild: {
        state: "unknown",
        guildId: null,
        guildName: null,
        guildRole: null,
        observedAt: null,
        certainty: null
      },
      lastViewedAt: null,
      lastInvitedAt: null,
      lastLeaderboardSeenAt: capturedAt,
      lastLeaderboardSource: entry && (entry.typeHrid || entry.categoryHrid) ? {
        typeHrid: entry.typeHrid || null,
        categoryHrid: entry.categoryHrid || null,
        capturedAt
      } : null,
      ironCowLeaderboardSeenAt: isIronCowLeaderboard(entry) ? capturedAt : null,
      standardLeaderboardSeenAt: isStandardLeaderboard(entry) ? capturedAt : null
    };
  }

  function isDiscoveryChannel(channel) {
    return typeof channel === "string" && /^\/chat_channel_types\/[a-z_]+$/.test(channel) &&
      !/^\/chat_channel_types\/(?:(?:steam|legacy)_)?(?:ironman|ironcow)$/.test(channel);
  }

  function playerFromDiscovery(entry, observedAt) {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim() || entry.name.trim().length > 64 ||
      !isDiscoveryChannel(entry.channel)) return null;
    return { ...playerFromLeaderboard(entry, observedAt), lastLeaderboardSeenAt: null,
      firstChatSeenAt: observedAt, firstChatChannel: entry.channel,
      ironCowChatSeenAt: ["ironcow", "legacy_ironcow"].includes(entry.gameMode) ? observedAt : null,
      systemAnnouncementSeenAt: entry.systemAnnouncement === true ? observedAt : null };
  }

  function unqueriedPlayers(players, identity = null, query = "") {
    const needle = normalizeName(query);
    const selfName = identity?.characterName ? normalizeName(identity.characterName) : "";
    const filtered = (players || []).filter((player) => !player.lastViewedAt && !player.profileNotFoundAt &&
      !(identity?.characterId != null && player.characterId === identity.characterId) &&
      !(selfName && player.normalizedName === selfName) &&
      (!needle || player.normalizedName.includes(needle)));
    return filtered
      .map((player) => ({
        player,
        priority: player.systemAnnouncementSeenAt ? 1 : 0,
        firstSeenMs: Date.parse(player.firstSeenAt)
      }))
      .sort((a, b) => (b.priority - a.priority) || (a.firstSeenMs - b.firstSeenMs) || a.player.currentName.localeCompare(b.player.currentName))
      .map((item) => item.player);
  }

  function playerFromInvite(name, attemptedAt) {
    const currentName = safeString(name).trim();
    return {
      playerKey: playerKey(null, currentName),
      characterId: null,
      currentName,
      normalizedName: normalizeName(currentName),
      nameAliases: [],
      firstSeenAt: attemptedAt,
      lastSeenAt: attemptedAt,
      latestGuild: {
        state: "unknown",
        guildId: null,
        guildName: null,
        guildRole: null,
        observedAt: null,
        certainty: null
      },
      lastViewedAt: null,
      lastInvitedAt: attemptedAt
    };
  }

  function playerFromGuildMember(character, guild, observedAt) {
    const currentName = safeString(character && character.name).trim();
    const characterId = nullableNumber(character && character.characterId);
    return {
      playerKey: playerKey(characterId, currentName),
      characterId,
      currentName,
      normalizedName: normalizeName(currentName),
      nameAliases: [],
      firstSeenAt: observedAt,
      lastSeenAt: observedAt,
      latestGuild: {
        state: "joined",
        guildId: nullableNumber(guild && guild.guildId),
        guildName: safeString(guild && guild.guildName).trim() || null,
        guildRole: safeString(character && character.role).trim() || null,
        observedAt,
        certainty: "guild_roster"
      },
      lastViewedAt: null,
      lastInvitedAt: null
    };
  }

  function makeObservation(profile, context, viewedAt, randomUUID) {
    const player = playerFromProfile(profile, viewedAt);
    return {
      id: uuid(randomUUID),
      playerKey: player.playerKey,
      characterName: player.currentName,
      gameMode: ["standard", "ironcow", "legacy_ironcow"].includes(profile?.gameMode) ? profile.gameMode : null,
      viewedAt,
      source: context && context.leaderboard ? "leaderboard" : (context && context.source) || "unknown",
      leaderboard: context && context.leaderboard ? structuredCloneSafe(context.leaderboard) : null,
      guildSnapshot: guildSnapshot(profile, viewedAt),
      activitySnapshot: activitySnapshot(profile, viewedAt),
      presenceSnapshot: profile?.presenceSnapshot ? structuredCloneSafe(profile.presenceSnapshot) : null,
      progressSnapshot: profile?.progressSnapshot ? structuredCloneSafe(profile.progressSnapshot) : null
    };
  }

  function makeInviteEvent(name, attemptedAt, recruiter, linkedObservationId, randomUUID) {
    const normalizedName = normalizeName(name);
    return {
      id: uuid(randomUUID),
      playerKey: playerKey(null, name),
      requestedName: safeString(name).trim(),
      normalizedName,
      attemptedAt,
      confirmedAt: null,
      detectedAt: null,
      outcome: "pending",
      errorKey: null,
      correlation: null,
      source: "native_guild_form",
      recruiter: recruiter ? structuredCloneSafe(recruiter) : null,
      linkedObservationId: linkedObservationId || null
    };
  }

  function applyInviteOutcome(event, outcome, confirmedAt, correlation, errorKey) {
    const safeOutcome = OUTCOMES.has(outcome) ? outcome : "unknown_error";
    if (!event || event.outcome !== "pending") return event;
    return {
      ...event,
      outcome: safeOutcome,
      confirmedAt: confirmedAt || null,
      errorKey: errorKey || null,
      correlation: correlation || null
    };
  }

  function outcomeFromErrorKey(key) {
    return ERROR_OUTCOME[key] || "unknown_error";
  }

  function structuredCloneSafe(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function isIsoDate(value) {
    return typeof value === "string" && Number.isFinite(Date.parse(value));
  }

  function latestInviteForPlayer(events, key) {
    return (events || [])
      .filter((event) => event.playerKey === key)
      .sort((a, b) => inviteTime(b) - inviteTime(a))[0] || null;
  }

  function inviteTime(event) {
    return Date.parse(event?.attemptedAt || event?.detectedAt || event?.confirmedAt || "") || 0;
  }

  function canonicalList(value) {
    if (!Array.isArray(value)) return null;
    return value
      .map((item) => [JSON.stringify(item), item])
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map((pair) => pair[1]);
  }

  function positiveDelta(previous, current) {
    const before = nullableNumber(previous);
    const after = nullableNumber(current);
    return before !== null && after !== null && after > before ? after - before : null;
  }

  function profileEvidenceBetween(previous, current) {
    const before = previous?.progressSnapshot;
    const after = current?.progressSnapshot;
    if (!before || !after) return { comparable: false, evidence: [] };
    const evidence = [];
    let comparable = false;
    for (const key of PROFILE_METRIC_KEYS) {
      if (nullableNumber(before.metrics?.[key]) !== null && nullableNumber(after.metrics?.[key]) !== null) comparable = true;
      const delta = positiveDelta(before.metrics?.[key], after.metrics?.[key]);
      if (delta !== null) evidence.push({ source: "profile", kind: "metric", key, delta, at: current.viewedAt });
    }
    const compareCollections = (name, keyField, valueField) => {
      const beforeItems = Array.isArray(before[name]) ? before[name] : null;
      const afterItems = Array.isArray(after[name]) ? after[name] : null;
      if (!beforeItems || !afterItems) return;
      const previousMap = new Map(beforeItems.map((item) => [item[keyField], item]));
      for (const item of afterItems) {
        const earlier = previousMap.get(item[keyField]);
        if (earlier && nullableNumber(earlier[valueField]) !== null && nullableNumber(item[valueField]) !== null) comparable = true;
        const delta = positiveDelta(earlier?.[valueField], item[valueField]);
        if (delta !== null) {
          evidence.push({ source: "profile", kind: name, key: item[keyField], delta, at: current.viewedAt });
        }
      }
    };
    compareCollections("skills", "skillHrid", "experience");
    compareCollections("achievements", "achievementHrid", "progress");
    compareCollections("houseRooms", "roomHrid", "level");
    for (const name of ["equipment", "equippedAbilities"]) {
      const beforeItems = canonicalList(before[name]);
      const afterItems = canonicalList(after[name]);
      if (beforeItems && afterItems) {
        comparable = true;
        if (JSON.stringify(beforeItems) !== JSON.stringify(afterItems)) {
          evidence.push({ source: "profile", kind: `${name}_changed`, key: name, delta: null, at: current.viewedAt });
        }
      }
    }
    return { comparable, evidence };
  }

  function leaderboardSeriesKey(entry) {
    return [entry?.typeHrid || "", entry?.categoryHrid || "", entry?.filterKey || ""].join("|");
  }

  function isPlayerLeaderboard(value) {
    return !/(^|[\/_])guild(?:$|[\/_])/i.test(String(value?.typeHrid || ""));
  }

  function leaderboardExperienceValue(entry) {
    if (entry?.noGuildConfirmedAtCapture !== true) return null;
    return nullableNumber(entry.experienceValue);
  }

  function leaderboardEvidenceBetween(previous, current) {
    if (!previous || !current || leaderboardSeriesKey(previous) !== leaderboardSeriesKey(current)) {
      return { comparable: false, evidence: [] };
    }
    const before = leaderboardExperienceValue(previous);
    const after = leaderboardExperienceValue(current);
    if (before === null || after === null) return { comparable: false, evidence: [] };
    const delta = positiveDelta(before, after);
    const evidence = delta === null
      ? []
      : [{ source: "leaderboard", kind: "experience", key: current.categoryHrid || "experience", delta, at: current.capturedAt }];
    return { comparable: true, evidence };
  }

  const dataIndexCache = new WeakMap();

  function buildEngagementBase(entries) {
    const confirmed = (entries || [])
      .filter((entry) => entry.noGuildConfirmedAtCapture === true)
      .map((entry) => ({ entry, time: Date.parse(entry.capturedAt || 0) }))
      .sort((a, b) => a.time - b.time)
      .map((item) => item.entry);
    const evidence = [];
    let comparisonCount = 0;
    const series = new Map();
    for (const entry of confirmed) {
      const key = leaderboardSeriesKey(entry);
      const previous = series.get(key);
      const result = leaderboardEvidenceBetween(previous, entry);
      if (result.comparable) comparisonCount += 1;
      evidence.push(...result.evidence);
      series.set(key, entry);
    }
    if (evidence.length > 1) {
      const timed = evidence.map((item) => ({ item, time: Date.parse(item.at || 0) }));
      timed.sort((a, b) => b.time - a.time);
      for (let i = 0; i < timed.length; i += 1) evidence[i] = timed[i].item;
    }
    return { entries: confirmed, evidence, comparisonCount };
  }

  function buildHistoryIndex(source) {
    const invites = new Map();
    const inviteLists = new Map();
    const observationLists = new Map();
    const observations = new Map();
    const leaderboardEntryLists = new Map();
    const categories = new Map();
    const ranks = new Map();
    const categoryRanks = new Map();
    const totalLevels = new Map();

    for (const event of source.inviteEvents || []) {
      if (!inviteLists.has(event.playerKey)) inviteLists.set(event.playerKey, []);
      inviteLists.get(event.playerKey).push(event);
      const previous = invites.get(event.playerKey);
      if (!previous || inviteTime(event) > inviteTime(previous)) {
        invites.set(event.playerKey, event);
      }
    }
    for (const event of source.profileObservations || []) {
      if (!observationLists.has(event.playerKey)) observationLists.set(event.playerKey, []);
      observationLists.get(event.playerKey).push(event);
      const category = event.leaderboard?.categoryHrid;
      if (category) {
        if (!categories.has(event.playerKey)) categories.set(event.playerKey, new Set());
        categories.get(event.playerKey).add(category);
      }
      const rank = nullableNumber(event.leaderboard?.rank);
      if (rank !== null) {
        const current = ranks.get(event.playerKey);
        if (current === undefined || rank < current) ranks.set(event.playerKey, rank);
        if (category) {
          if (!categoryRanks.has(event.playerKey)) categoryRanks.set(event.playerKey, new Map());
          const playerRanks = categoryRanks.get(event.playerKey);
          const categoryRank = playerRanks.get(category);
          if (categoryRank === undefined || rank < categoryRank) playerRanks.set(category, rank);
        }
      }
    }
    for (const [playerKey, events] of observationLists) {
      if (events.length > 1) {
        const timed = events.map((event) => ({ event, time: Date.parse(event.viewedAt || 0) }));
        timed.sort((a, b) => b.time - a.time);
        for (let i = 0; i < timed.length; i += 1) events[i] = timed[i].event;
      }
      const latest = events[0];
      observations.set(playerKey, latest);
      const totalLevel = nullableNumber(events.find((event) =>
        nullableNumber(event.progressSnapshot?.metrics?.totalLevel) !== null
      )?.progressSnapshot?.metrics?.totalLevel);
      if (totalLevel !== null) totalLevels.set(playerKey, totalLevel);
    }
    for (const entry of source.leaderboardEntries || []) {
      if (!leaderboardEntryLists.has(entry.playerKey)) leaderboardEntryLists.set(entry.playerKey, []);
      leaderboardEntryLists.get(entry.playerKey).push(entry);
      if (entry.categoryHrid) {
        if (!categories.has(entry.playerKey)) categories.set(entry.playerKey, new Set());
        categories.get(entry.playerKey).add(entry.categoryHrid);
      }
      const rank = nullableNumber(entry.rank);
      if (rank !== null) {
        const current = ranks.get(entry.playerKey);
        if (current === undefined || rank < current) ranks.set(entry.playerKey, rank);
        if (entry.categoryHrid) {
          if (!categoryRanks.has(entry.playerKey)) categoryRanks.set(entry.playerKey, new Map());
          const playerRanks = categoryRanks.get(entry.playerKey);
          const categoryRank = playerRanks.get(entry.categoryHrid);
          if (categoryRank === undefined || rank < categoryRank) playerRanks.set(entry.categoryHrid, rank);
        }
      }
    }
    const engagementBases = new Map();
    for (const [playerKey, entries] of leaderboardEntryLists) {
      engagementBases.set(playerKey, buildEngagementBase(entries));
    }
    const index = {
      invites,
      inviteLists,
      observationLists,
      observations,
      leaderboardEntryLists,
      categories,
      ranks,
      categoryRanks,
      totalLevels,
      engagementBases
    };
    return index;
  }

  const emptyRecords = Object.freeze([]);
  const historyIndexCaches = {
    inviteEvents: new WeakMap(), profileObservations: new WeakMap(), leaderboardEntries: new WeakMap()
  };

  function historyIndex(name, records = emptyRecords) {
    records = records || emptyRecords;
    const cache = historyIndexCaches[name];
    if (!cache.has(records)) cache.set(records, buildHistoryIndex({ [name]: records }));
    return cache.get(records);
  }

  const mergedHistoryCache = new WeakMap();
  const recruitmentMemoCache = new WeakMap();

  function mergeHistoryMaps(observations, entries) {
    let byEntries = mergedHistoryCache.get(observations);
    if (byEntries?.has(entries)) return byEntries.get(entries);
    const categories = new Map(observations.categories);
    for (const [key, values] of entries.categories) {
      categories.set(key, new Set([...(categories.get(key) || []), ...values]));
    }
    const ranks = new Map(observations.ranks);
    for (const [key, value] of entries.ranks) ranks.set(key, Math.min(ranks.get(key) ?? Infinity, value));
    const categoryRanks = new Map(observations.categoryRanks);
    for (const [key, values] of entries.categoryRanks) {
      const combined = new Map(categoryRanks.get(key));
      for (const [category, value] of values) combined.set(category, Math.min(combined.get(category) ?? Infinity, value));
      categoryRanks.set(key, combined);
    }
    const merged = { categories, ranks, categoryRanks };
    if (!byEntries) {
      byEntries = new WeakMap();
      mergedHistoryCache.set(observations, byEntries);
    }
    byEntries.set(entries, merged);
    return merged;
  }

  // Arrays and records are immutable snapshots. Replacing one store must not
  // invalidate the expensive history calculations for the other stores.
  function dataIndex(data) {
    const source = data && typeof data === "object" ? data : {};
    const cached = dataIndexCache.get(source);
    if (cached) return cached;
    const invites = historyIndex("inviteEvents", source.inviteEvents);
    const observations = historyIndex("profileObservations", source.profileObservations);
    const entries = historyIndex("leaderboardEntries", source.leaderboardEntries);
    const index = {
      invites: invites.invites, inviteLists: invites.inviteLists,
      observationLists: observations.observationLists, observations: observations.observations,
      totalLevels: new Map(observations.totalLevels),
      leaderboardEntryLists: entries.leaderboardEntryLists, engagementBases: entries.engagementBases,
      ...mergeHistoryMaps(observations, entries)
    };
    for (const player of source.players || []) {
      const social = player.socialSnapshot;
      if (!social) continue;
      const metricObservation = observations.observationLists.get(player.playerKey)?.find((event) =>
        nullableNumber(event.progressSnapshot?.metrics?.totalLevel) !== null);
      if (!metricObservation || Date.parse(social.observedAt) >= Date.parse(metricObservation.viewedAt)) {
        index.totalLevels.set(player.playerKey, social.totalLevel);
      }
    }
    const players = source.players || [];
    const memo = new Map();
    recruitmentMemoCache.set(index, memo);
    Object.defineProperty(index, "recruitment", {
      enumerable: true,
      configurable: true,
      get() {
        const map = new Map();
        for (const player of players) {
          let evidence = memo.get(player.playerKey);
          if (!evidence) {
            evidence = recruitmentEvidence(player, index);
            memo.set(player.playerKey, evidence);
          }
          map.set(player.playerKey, evidence);
        }
        Object.defineProperty(index, "recruitment", {
          value: map,
          enumerable: true,
          configurable: true,
          writable: true
        });
        return map;
      }
    });
    dataIndexCache.set(source, index);
    return index;
  }

  function socialActivityState(player, now = Date.now(), observation = null) {
    const snapshot = player?.socialSnapshot;
    if (!snapshot) return null;
    if (observation && Date.parse(observation.viewedAt) > Date.parse(snapshot.observedAt)) return null;
    const elapsedDays = Math.floor(Math.max(0, now - Date.parse(snapshot.observedAt)) / 86400000);
    if (snapshot.offlineDays !== null && snapshot.offlineDays + elapsedDays > 14) return "offline";
    if (snapshot.icon && elapsedDays <= 14) return "online";
    return null;
  }

  function engagementAssessment(player, _observations, leaderboardEntries, now = Date.now(), options = {}) {
    const latestObservation = options.dataIndex?.observations.get(player?.playerKey) ||
      [...(_observations || [])].sort((a, b) => Date.parse(b.viewedAt) - Date.parse(a.viewedAt))[0];
    const socialState = socialActivityState(player, now, latestObservation);
    if (socialState) return { state: socialState, evidence: [], latestEvidence: null, comparisonCount: 0, source: "social" };
    const windowMs = Number(options.windowMs) || app.config.engagementWindowMs;
    if (player?.latestGuild?.state !== "none") return { state: "not_applicable", evidence: [], comparisonCount: 0 };
    const base = options.dataIndex
      ? options.dataIndex.engagementBases.get(player.playerKey) || { entries: [], evidence: [], comparisonCount: 0 }
      : buildEngagementBase((leaderboardEntries || []).filter((entry) => entry.playerKey === player.playerKey));
    const { entries, evidence, comparisonCount } = base;
    const recentEvidence = evidence.find((item) => now - Date.parse(item.at || 0) <= windowMs) || null;
    if (recentEvidence) {
      return { state: "online", evidence, latestEvidence: recentEvidence, comparisonCount };
    }
    if (entries.length >= 1) return { state: "offline", evidence, latestEvidence: null, comparisonCount };
    return { state: "insufficient", evidence, latestEvidence: null, comparisonCount };
  }

  function playerStatus(player, invite) {
    if (player.latestGuild && player.latestGuild.state === "joined") return "has_guild";
    if (invite && ["pending", "sent"].includes(invite.outcome)) return "invited";
    if (player.latestGuild && player.latestGuild.state === "none") return "no_guild";
    return "unknown";
  }

  function inviteFollowup(player, observations, invite) {
    if (!invite) return { state: "never_invited", at: null };
    if (invite.outcome !== "sent") return { state: "not_sent", at: null };
    const start = inviteTime(invite);
    const snapshots = [...(observations || []).map((event) => event.guildSnapshot), player.latestGuild]
      .filter((snapshot) => snapshot && Date.parse(snapshot.observedAt || "") > start && ["joined", "none"].includes(snapshot.state))
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
    if (!snapshots.length) return { state: "not_reviewed", at: null };
    const latest = snapshots[0];
    if (latest.state === "none") return { state: "still_none", at: latest.observedAt };
    const recruiter = invite.recruiter || {};
    const ownGuild = (snapshot) => snapshot.guildId != null && recruiter.guildId != null
      ? Number(snapshot.guildId) === Number(recruiter.guildId)
      : Boolean(snapshot.guildName && recruiter.guildName && normalizeName(snapshot.guildName) === normalizeName(recruiter.guildName));
    if (ownGuild(latest)) {
      const first = snapshots.filter(ownGuild).at(-1);
      return { state: "joined_own", at: latest.observedAt, firstObservedAt: first.observedAt, guildName: latest.guildName };
    }
    const comparable = latest.guildId != null && recruiter.guildId != null || Boolean(latest.guildName && recruiter.guildName);
    return { state: comparable ? "joined_other" : "joined_unknown", at: latest.observedAt, guildName: latest.guildName };
  }

  const recruitmentObservationCache = new WeakMap();
  const recruitmentEntryCache = new WeakMap();

  function addRecentRank(ranks, record, at) {
    const key = leaderboardSeriesKey(record);
    if (nullableNumber(record.rank) === null) return;
    if (!ranks.has(key) || Date.parse(at) > Date.parse(ranks.get(key).at)) {
      ranks.set(key, { category: record.categoryHrid, type: record.typeHrid, filterKey: record.filterKey, rank: Number(record.rank), at });
    }
  }

  function recruitmentObservationEvidence(observations) {
    if (recruitmentObservationCache.has(observations)) return recruitmentObservationCache.get(observations);
    const skills = new Map();
    const ranks = new Map();
    // Observation lists are already newest first; missing values stay missing.
    for (const observation of observations) {
      for (const skill of observation.progressSnapshot?.skills || []) {
        const key = skill.skillHrid?.split("/").pop();
        if (key && !skills.has(key) && nullableNumber(skill.level) !== null) {
          skills.set(key, { level: Number(skill.level), at: observation.viewedAt });
        }
      }
      if (observation.leaderboard) addRecentRank(ranks, observation.leaderboard, observation.viewedAt);
    }
    const result = { skills, ranks };
    recruitmentObservationCache.set(observations, result);
    return result;
  }

  function recruitmentEntryEvidence(entries) {
    if (recruitmentEntryCache.has(entries)) return recruitmentEntryCache.get(entries);
    const ranks = new Map();
    for (const entry of entries) addRecentRank(ranks, entry, entry.capturedAt);
    const growth = [];
    const series = new Map();
    const sorted = entries
      .map((entry) => ({ entry, time: Date.parse(entry.capturedAt) }))
      .sort((a, b) => a.time - b.time);
    for (const { entry } of sorted) {
      if (leaderboardExperienceValue(entry) === null) continue;
      const key = leaderboardSeriesKey(entry);
      const before = series.get(key);
      if (before && entry.experienceValue > before.experienceValue) {
        growth.push({ from: before.capturedAt, at: entry.capturedAt, category: entry.categoryHrid, delta: entry.experienceValue - before.experienceValue });
      }
      series.set(key, entry);
    }
    const result = { ranks, growth };
    recruitmentEntryCache.set(entries, result);
    return result;
  }

  function recruitmentEvidence(player, index) {
    const observations = index.observationLists.get(player.playerKey) || emptyRecords;
    const entries = index.leaderboardEntryLists.get(player.playerKey) || emptyRecords;
    const profiles = recruitmentObservationEvidence(observations);
    const leaderboard = recruitmentEntryEvidence(entries);
    const ranks = new Map(profiles.ranks);
    for (const [key, rank] of leaderboard.ranks) {
      if (!ranks.has(key) || Date.parse(rank.at) > Date.parse(ranks.get(key).at)) ranks.set(key, rank);
    }
    return {
      skills: profiles.skills, ranks: [...ranks.values()], growth: leaderboard.growth,
      followup: inviteFollowup(player, observations, index.invites.get(player.playerKey))
    };
  }

  function recruitmentFor(player, index) {
    if (!player || !index) return recruitmentEvidence(player, index);
    const memo = recruitmentMemoCache.get(index);
    if (memo) {
      let evidence = memo.get(player.playerKey);
      if (!evidence) {
        evidence = recruitmentEvidence(player, index);
        memo.set(player.playerKey, evidence);
      }
      return evidence;
    }
    return index.recruitment?.get(player.playerKey) || recruitmentEvidence(player, index);
  }

  function normalizeRankType(value) {
    const key = String(value || "").split("/").pop().toLowerCase();
    if (key === "ironcow") return "ironman";
    if (key === "steam_ironcow") return "steam_ironman";
    return key;
  }

  function hasActiveRecruitmentFilter(options) {
    if (!options) return false;
    return Boolean(
      Number(options.growthDays) ||
      Number(options.guildDays) ||
      (options.followup && options.followup !== "all") ||
      (options.skill && options.skill !== "all") ||
      (options.maxRank !== undefined && options.maxRank !== "")
    );
  }

  function recruitmentMatch(player, options, index, now = Date.now()) {
    const reasons = [];
    for (const key of ["minSkillLevel", "maxRank"]) {
      if (key === "minSkillLevel" && (!options?.skill || options.skill === "all")) continue;
      const value = options?.[key];
      if (value !== undefined && value !== "" && (!Number.isInteger(Number(value)) || Number(value) < 1)) return { matches: false, reasons };
    }
    if (!hasActiveRecruitmentFilter(options)) return { matches: true, reasons };
    const evidence = recruitmentFor(player, index);
    const day = 24 * 60 * 60 * 1000;
    const growthDays = Number(options?.growthDays) || 0;
    const guildDays = Number(options?.guildDays) || 0;
    if (growthDays) {
      const growth = evidence.growth.filter((item) => Date.parse(item.from) >= now - growthDays * day && Date.parse(item.at) <= now).at(-1);
      if (!growth) return { matches: false, reasons };
      reasons.push({ kind: "growth", ...growth });
    }
    if (guildDays) {
      const at = Date.parse(player.latestGuild?.observedAt || "");
      if (!(at >= now - guildDays * day && at <= now)) return { matches: false, reasons };
      reasons.push({ kind: "guild", at: player.latestGuild.observedAt });
    }
    const followup = options?.followup;
    if (followup && followup !== "all") {
      if (evidence.followup.state !== followup) return { matches: false, reasons };
      reasons.push({ kind: "followup", state: followup });
    }
    const skill = options?.skill;
    if (skill && skill !== "all") {
      const recorded = evidence.skills.get(skill);
      const minimum = Number(options.minSkillLevel) || 0;
      if (!recorded || recorded.level < minimum) return { matches: false, reasons };
      reasons.push({ kind: "skill", category: skill, ...recorded });
    }
    const maximum = Number(options?.maxRank) || 0;
    if (maximum) {
      const expectedType = options.rankType && options.rankType !== "all" ? normalizeRankType(options.rankType) : "";
      const rank = evidence.ranks.filter((item) => (
        (!options.category || options.category === "all" || item.category === options.category) &&
        (!expectedType || normalizeRankType(item.type) === expectedType) && item.rank <= maximum
      )).sort((a, b) => a.rank - b.rank)[0];
      if (!rank) return { matches: false, reasons };
      reasons.push({ kind: "rank", ...rank });
    }
    return { matches: true, reasons };
  }

  function isIronCowLeaderboard(record) {
    return /^(?:steam_)?(?:ironman|ironcow)$/.test(String(record?.typeHrid || "").split("/").pop());
  }

  function isStandardLeaderboard(record) {
    return /^(?:steam_)?standard$/.test(String(record?.typeHrid || "").split("/").pop());
  }

  function hasStandardLeaderboardEvidence(player, index) {
    return Boolean(player?.standardLeaderboardSeenAt) ||
      (index?.leaderboardEntryLists.get(player?.playerKey) || []).some(isStandardLeaderboard);
  }

  function isIronCowPlayer(player, index, observation = null) {
    if (!player) return false;
    const observations = index?.observationLists.get(player.playerKey) || (observation ? [observation] : []);
    const mode = observations.find((event) => ["standard", "ironcow", "legacy_ironcow"].includes(event.gameMode))?.gameMode;
    if (mode) return mode === "ironcow" || mode === "legacy_ironcow";
    return Boolean(player.ironCowChatSeenAt || player.ironCowLeaderboardSeenAt) ||
      observations.some((event) => isIronCowLeaderboard(event.leaderboard)) ||
      (index?.leaderboardEntryLists.get(player.playerKey) || []).some(isIronCowLeaderboard);
  }

  function filterPlayers(players, options, invites, observations, leaderboardEntries, existingIndex = null, now = Date.now()) {
    const query = normalizeName(options && options.query);
    const status = options && options.status;
    const guildState = options && options.guildState;
    const inviteOutcome = options && options.inviteOutcome;
    const activityState = options && options.activityState;
    const engagementState = options && options.engagementState;
    const category = options && options.category;
    const days = Number(options && options.days) || 0;
    const sort = (options && options.sort) || "lastViewedAt";
    const direction = options && options.direction === "asc" ? 1 : -1;
    const index = existingIndex || dataIndex({
      players: players || [],
      inviteEvents: invites || [],
      profileObservations: observations || [],
      leaderboardEntries: leaderboardEntries || []
    });
    const cutoff = days ? now - days * 24 * 60 * 60 * 1000 : 0;
    const filterStatus = Boolean(status && status !== "all");
    const filterGuild = Boolean(guildState && guildState !== "all");
    const filterInvite = Boolean(inviteOutcome && inviteOutcome !== "all");
    const filterActivity = Boolean(activityState && activityState !== "all");
    const filterEngagement = Boolean(engagementState && engagementState !== "all");
    const filterCategory = Boolean(category && category !== "all");
    const filterRecruitment = hasActiveRecruitmentFilter(options);
    const filtered = (players || []).filter((player) => {
      if (query) {
        const currentMatch = (player.normalizedName || normalizeName(player.currentName)).includes(query);
        if (!currentMatch && !(player.nameAliases || []).some((alias) => normalizeName(alias).includes(query))) return false;
      }
      if (filterStatus || filterInvite) {
        const invite = index.invites.get(player.playerKey);
        if (filterStatus && playerStatus(player, invite) !== status) return false;
        if (inviteOutcome === "never_submitted") {
          if (index.inviteLists.get(player.playerKey)?.length) return false;
        } else if (filterInvite && invite?.outcome !== inviteOutcome) return false;
      }
      if (filterGuild && player.latestGuild?.state !== guildState) return false;
      if (options?.excludeIronCow && isIronCowPlayer(player, index)) return false;
      if (filterActivity || filterEngagement) {
        const playerObservations = index.observationLists.get(player.playerKey) || emptyRecords;
        if (filterActivity && activityStateForObservation(playerObservations[0]) !== activityState) return false;
        if (filterEngagement) {
          const assessment = engagementAssessment(player, playerObservations, leaderboardEntries, now, { dataIndex: index });
          if (engagementState === "playing") {
            const recentlyObserved = playerObservations.some((event) => {
              const age = now - Date.parse(event.viewedAt);
              return age >= 0 && age <= app.config.engagementWindowMs && observationIndicatesOnline(event);
            });
            const recentlyInferred = assessment.state === "online" && assessment.evidence.some((item) => {
              const age = now - Date.parse(item.at);
              return age >= 0 && age <= app.config.engagementWindowMs;
            });
            if (!recentlyObserved && !recentlyInferred && socialActivityState(player, now, playerObservations[0]) !== "online") return false;
          } else if (assessment.state !== engagementState) return false;
        }
      }
      if (filterCategory && !index.categories.get(player.playerKey)?.has(category)) return false;
      if (cutoff) {
        const latestActivity = Math.max(Date.parse(player.lastViewedAt || 0) || 0, Date.parse(player.lastInvitedAt || 0) || 0);
        if (latestActivity < cutoff) return false;
      }
      if (filterRecruitment && !recruitmentMatch(player, options, index, now).matches) return false;
      return true;
    });
    if (sort === "name") {
      return filtered.sort((a, b) => direction * a.currentName.localeCompare(b.currentName));
    }
    if (sort === "rank") {
      const rankFor = (player) => filterCategory
        ? index.categoryRanks.get(player.playerKey)?.get(category) ?? Number.POSITIVE_INFINITY
        : index.ranks.get(player.playerKey) ?? Number.POSITIVE_INFINITY;
      return filtered.sort((a, b) => direction * (rankFor(a) - rankFor(b)));
    }
    if (sort === "totalLevel") {
      return filtered.sort((a, b) => {
        const aLevel = index.totalLevels.get(a.playerKey);
        const bLevel = index.totalLevels.get(b.playerKey);
        if (aLevel === undefined) return bLevel === undefined ? 0 : 1;
        if (bLevel === undefined) return -1;
        return direction * (aLevel - bLevel);
      });
    }
    return filtered
      .map((player) => ({ player, value: Date.parse(player[sort] || 0) || 0 }))
      .sort((a, b) => direction * (a.value - b.value))
      .map((item) => item.player);
  }

  app.core = Object.freeze({
    OUTCOMES,
    ACTIVITY_STATES,
    ENGAGEMENT_STATES,
    PROFILE_METRIC_KEYS,
    ERROR_OUTCOME,
    normalizeName,
    nullableNumber,
    isoNow,
    uuid,
    playerKey,
    guildSnapshot,
    activitySnapshot,
    activityStateForObservation,
    observationIndicatesOnline,
    mergePlayer,
    laterIso,
    playerFromProfile,
    playerFromLeaderboard,
    playerFromDiscovery,
    unqueriedPlayers,
    isDiscoveryChannel,
    playerFromInvite,
    playerFromGuildMember,
    makeObservation,
    makeInviteEvent,
    applyInviteOutcome,
    outcomeFromErrorKey,
    isIsoDate,
    latestInviteForPlayer,
    inviteTime,
    inviteFollowup,
    recruitmentEvidence,
    recruitmentFor,
    recruitmentMatch,
    profileEvidenceBetween,
    leaderboardEvidenceBetween,
    leaderboardExperienceValue,
    isPlayerLeaderboard,
    dataIndex,
    engagementAssessment,
    socialActivityState,
    playerStatus,
    isIronCowPlayer,
    hasStandardLeaderboardEvidence,
    filterPlayers,
    structuredCloneSafe
  });
})(globalThis);

// ---- src/runtime/data-quality.js ----
(function initDataQuality(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const stores = ["players", "profileObservations", "inviteEvents", "leaderboardCaptures", "leaderboardEntries"];

  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => [key, canonical(value[key])]));
  }

  function signature(record) {
    const { id: _id, pk: _pk, namespace: _namespace, ...content } = record;
    return JSON.stringify(canonical(content));
  }

  function inviteSignature(record) {
    // Preserve distinct attempts, sources and recruiter identities. Mutable result
    // fields may differ between two observations of the same original attempt.
    const { outcome: _outcome, confirmedAt: _confirmed, errorKey: _error, correlation: _correlation,
      linkedObservationId: _observation, ...attempt } = record;
    return signature(attempt);
  }

  function mergeInvite(existing, incoming) {
    if (inviteSignature(existing) !== inviteSignature(incoming)) return { record: existing, conflict: true };
    const uncertain = new Set(["pending", "timeout", "ambiguous", "unknown_error"]);
    if (existing.outcome !== incoming.outcome && !uncertain.has(existing.outcome) && !uncertain.has(incoming.outcome)) {
      return { record: existing, conflict: true };
    }
    const weight = (event) => event.outcome === "pending" ? 0 : uncertain.has(event.outcome) ? 1 : 2;
    const useIncoming = weight(incoming) > weight(existing) || (
      weight(incoming) === weight(existing) &&
      Date.parse(incoming.confirmedAt || incoming.detectedAt || 0) > Date.parse(existing.confirmedAt || existing.detectedAt || 0)
    );
    const chosen = useIncoming ? incoming : existing;
    return { record: { ...chosen, id: existing.id, linkedObservationId: chosen.linkedObservationId || existing.linkedObservationId || incoming.linkedObservationId || null }, conflict: false };
  }

  function identityMatches(players, incoming) {
    const id = core.nullableNumber(incoming.characterId);
    const name = incoming.normalizedName || core.normalizeName(incoming.currentName);
    const sameName = players.filter((p) => p.normalizedName === name);
    const identified = sameName.filter((p) => p.characterId != null);
    if (id !== null) {
      const sameId = players.filter((p) => Number(p.characterId) === id && p.characterId != null);
      const conflict = identified.some((p) => Number(p.characterId) !== id);
      // A current ID-bearing observation can resolve temporary records, but
      // never overwrite a different known ID with the same name.
      return [...sameId, ...(!conflict ? sameName.filter((p) => p.characterId == null) : [])];
    }
    const ids = new Set(identified.map((p) => Number(p.characterId)));
    if (ids.size === 1) return identified;
    return sameName.filter((p) => p.characterId == null);
  }

  function mergeIdentity(players, incoming) {
    const matches = identityMatches(players, incoming);
    let player = null;
    for (const match of matches) player = core.mergePlayer(player, match);
    player = core.mergePlayer(player, incoming);
    return { player, oldKeys: matches.map((p) => p.playerKey).filter((key) => key !== player.playerKey) };
  }

  function nameConflicts(players) {
    const names = new Map();
    for (const player of players) {
      if (!names.has(player.normalizedName)) names.set(player.normalizedName, []);
      names.get(player.normalizedName).push(player);
    }
    return [...names.values()].filter((rows) => rows.length > 1)
      .map((rows) => ({ name: rows[0].currentName, playerKeys: rows.map((p) => p.playerKey) }));
  }

  function compactSnapshot(source, options = {}) {
    const clone = options.clone !== false;
    const data = Object.fromEntries(stores.map((name) => [name, clone ? core.structuredCloneSafe(source[name] || []) : [...(source[name] || [])]]));
    const aliases = new Map();
    const report = { removedObservations: 0, removedInvites: 0, updatedInvites: 0, eventConflicts: 0, identityConflicts: nameConflicts(data.players) };

    const observationBuckets = new Map();
    for (const observation of data.profileObservations) {
      const bucketKey = `${observation.playerKey || ""}\0${observation.viewedAt || ""}`;
      observationBuckets.set(bucketKey, (observationBuckets.get(bucketKey) || 0) + 1);
    }
    const observations = new Map();
    const keptObservations = [];
    for (const observation of data.profileObservations) {
      const bucketKey = `${observation.playerKey || ""}\0${observation.viewedAt || ""}`;
      if (observationBuckets.get(bucketKey) === 1) {
        keptObservations.push(observation);
        continue;
      }
      const key = signature(observation);
      if (observations.has(key)) {
        aliases.set(observation.id, observations.get(key).id);
        report.removedObservations += 1;
      } else {
        observations.set(key, observation);
        keptObservations.push(observation);
      }
    }
    data.profileObservations = keptObservations;

    const inviteBuckets = new Map();
    for (const invite of data.inviteEvents) {
      if (aliases.has(invite.linkedObservationId)) invite.linkedObservationId = aliases.get(invite.linkedObservationId);
      const bucketKey = `${invite.playerKey || ""}\0${invite.attemptedAt || ""}\0${invite.detectedAt || ""}\0${invite.requestedName || ""}`;
      inviteBuckets.set(bucketKey, (inviteBuckets.get(bucketKey) || 0) + 1);
    }
    const invites = new Map();
    const keptInvites = [];
    for (const invite of data.inviteEvents) {
      const bucketKey = `${invite.playerKey || ""}\0${invite.attemptedAt || ""}\0${invite.detectedAt || ""}\0${invite.requestedName || ""}`;
      if (inviteBuckets.get(bucketKey) === 1) {
        keptInvites.push(invite);
        continue;
      }
      const key = inviteSignature(invite);
      const existingIndex = invites.get(key);
      if (existingIndex === undefined) {
        invites.set(key, keptInvites.length);
        keptInvites.push(invite);
        continue;
      }
      const previous = keptInvites[existingIndex];
      const merged = mergeInvite(previous, invite);
      if (merged.conflict) {
        keptInvites.push(invite);
        report.eventConflicts += 1;
      } else {
        keptInvites[existingIndex] = merged.record;
        report.removedInvites += 1;
        if (signature(previous) !== signature(merged.record)) report.updatedInvites += 1;
      }
    }
    data.inviteEvents = keptInvites;
    return { data, report };
  }

  app.dataQuality = Object.freeze({ stores, canonical, signature, inviteSignature, mergeInvite, identityMatches, mergeIdentity, nameConflicts, compactSnapshot });
})(globalThis);

// ---- src/localization.js ----
(function initLocalization(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const messages = {
    zh: {
      guildDirectory: "公会统计",
      guildDirectoryCount: "累计发现 {count} 个公会（按 ID 去重）",
      guildDirectoryLoading: "打开公会排行榜后自动保存公会 ID。",
      guildDirectoryHelp: "仅统计排行榜已返回的公会，可能未覆盖全服，也可能包含已解散公会。同站点各角色共用，刷新后保留；名单独立导出，不包含在角色备份中。",
      exportGuildDirectory: "导出公会 ID 名单",
      guildDirectoryExportFailed: "公会名单导出失败，请重试。",
      invitePages: "邀请助手页面",
      recordsPage: "招募记录",
      unqueriedPage: "待查询",
      unqueriedSearch: "搜索待查询玩家",
      unqueriedRules: "收录与查询规则",
      unqueriedResultPinned: "最新查询：{name}，已置顶",
      unqueriedResultOutsideFilters: "最新查询：{name}，不符合当前筛选，暂时置顶显示",
      unqueriedHelp: "收录铁牛频道以外的聊天玩家，以及标准榜（含 Steam）玩家；仅显示从未查看资料且为灰色的玩家，已知铁牛玩家仍排除。系统公告中的玩家优先显示，聊天玩家无需标准榜记录。点击单个玩家查询，不弹出游戏资料窗口；成功或明确返回“找不到角色名称”后移出。",
      unqueriedCount: "待查询 {count} 人 · 匹配 {shown} 人",
      unqueriedEmpty: "暂时没有符合条件的待查询玩家。收到非铁牛频道聊天或标准榜（含 Steam）数据后，未查看且为灰色的玩家会进入名单；已知铁牛玩家仍排除。",
      unqueriedNoMatch: "没有匹配的玩家，试试其他名字。",
      unqueriedPrevious: "上一页",
      unqueriedNext: "下一页",
      unqueriedLeaderboard: "排行榜",
      unqueriedChat: "聊天",
      unqueriedSystemAnnouncement: "系统公告",
      unqueriedExisting: "未查询的本地记录",
      unqueriedQuery: "查询资料",
      unqueriedQuerying: "查询中…",
      unqueriedTimeout: "{name} 的资料尚未返回，已保留在名单中，可重试。",
      rosterObserved: "公会成员页观察",
      rosterActivity: "活动",
      rosterCombat: "战斗",
      rosterPresence: "状态",
      rosterActivityBlank: "空白（未显示活动）",
      presence_online: "在线",
      presence_offline: "离线",
      presence_hidden: "隐藏",
      presence_unknown: "未知",
      launcher: "邀请助手",
      sidebar: "邀请助手",
      title: "邀请助手",
      currentVersion: "当前版本",
      latestVersion: "最新版本",
      updateUnchecked: "尚未检查",
      updateChecking: "检查中…",
      updateAvailable: "发现新版本",
      updateLatest: "已是最新",
      updateAhead: "当前版本领先于发布版",
      updateFailed: "检查失败",
      checkUpdate: "检查更新",
      retryUpdate: "重试",
      updateNow: "立即更新",
      subtitle: "招募记录",
      close: "关闭",
      settings: "设置",
      indicatorLocations: "指示器显示",
      showOnLeaderboards: "排行榜",
      showInChat: "聊天室",
      showInSocial: "社交列表",
      chatUnqueriedOnly: "聊天仅显示未查询 ID（每个 ID 一条）",
      chatUnqueriedOnlyHint: "当前聊天列表保留最早一条；查询成功后隐藏，关闭后恢复全部消息。",
      openProfile: "打开个人主页",
      profileUnavailable: "当前页面找不到该玩家的原生名字。",
      profileQueryUnavailable: "暂时无法查询个人资料，请确认游戏已连接；首次安装插件后请刷新游戏。",
      showUnviewedOnly: "仅显示未查看玩家",
      search: "搜索玩家",
      allStatuses: "全部状态",
      allGuildStates: "全部公会状态",
      allActivityStates: "全部活动状态",
      allEngagementStates: "全部游玩判断",
      allCategories: "全部排行榜",
      allInviteOutcomes: "全部邀请结果",
      allFollowups: "全部邀请后续",
      followup_never_invited: "没有邀请记录",
      followup_not_sent: "最近邀请未确认发送",
      followup_not_reviewed: "已发送 · 尚未复查",
      followup_still_none: "已发送 · 复查时无公会",
      followup_joined_own: "后续已观察到加入招募公会",
      followup_joined_other: "后续已观察到加入其他公会",
      followup_joined_unknown: "后续已观察到有公会",
      followupLabel: "邀请后续",
      firstObservedMember: "首次观察到入会",
      recruitmentFilters: "招募条件",
      recentCandidates: "筛选近期未邀请候选",
      invitableCandidates: "筛选可邀请角色",
      invitableCandidatesHelp: "本地记录：无公会，近 7 天有游玩记录或推测在游玩；排除已知铁牛角色及所有提交邀请记录（含失败和未确认），总等级从高到低。",
      recentOrInferredPlaying: "近期游玩或推测在游玩",
      neverSubmitted: "无提交邀请记录",
      resetFilters: "清除筛选",
      growthDays: "经验增长区间",
      growthAny: "不限经验增长",
      growth7: "近 7 天内两次采样有增长",
      growth30: "近 30 天内两次采样有增长",
      guildDays: "公会确认时间",
      guildAny: "不限公会确认时间",
      guild7: "近 7 天确认过公会状态",
      guild30: "近 30 天确认过公会状态",
      skill: "技能",
      allSkills: "不限技能",
      minSkillLevel: "技能最低等级",
      positiveInteger: "请输入大于 0 的整数，或留空取消限制。",
      maxRank: "最近记录排名不超过",
      rankType: "排名所属榜单",
      allRankTypes: "任意榜单类型",
      matchReasons: "匹配依据",
      growthRecorded: "经验增加",
      filterHelp: "增长条件要求两次采样都在所选区间内。等级、排名和公会状态均来自已有记录；不会自动查询。排名采用各榜单序列最近记录。",
      clearFilterHint: "没有匹配结果，可清除或放宽筛选条件。",
      maintenance: "检查与整理数据",
      maintenanceTitle: "整理当前角色的记录",
      maintenanceHelp: "只合并重复事件，保留时间不同的真实操作。身份或结果冲突不会自动处理。操作前会下载完整备份，请保留下载文件以便恢复。",
      maintenanceConfirm: "备份并整理记录",
      maintenanceClean: "没有可合并的重复记录。",
      maintenanceSuccess: "记录已整理，整理前备份已发起下载。",
      maintenanceChanged: "数据或当前角色已变化，未执行整理。请关闭后重新检查。",
      maintenanceFailed: "整理未完成，请重试；保留已下载的备份。",
      maintenanceBusy: "正在备份并整理当前角色的记录…",
      duplicateObservations: "可合并的资料副本",
      duplicateInvites: "可合并的邀请副本",
      updatedInvites: "可补齐的邀请结果",
      identityConflicts: "待核实的同名档案",
      eventConflicts: "保留待核实的结果冲突",
      importConflictHelp: "同 ID 的矛盾内容保留本地版本；不同 ID 的矛盾结果保留两条。",
      allTime: "全部时间",
      last7Days: "最近 7 天",
      last30Days: "最近 30 天",
      last90Days: "最近 90 天",
      noGuild: "无公会",
      hasGuild: "有公会",
      ironCowCharacter: "铁牛角色",
      ownGuild: "本公会成员",
      notChecked: "未查询",
      activityWork: "工作",
      activityOffline: "离线",
      activityNone: "无",
      activityUnrecorded: "无记录",
      playingNow: "在游玩",
      engagementOnline: "推测出在游玩",
      engagementOffline: "离线（未检测到仍在游玩）",
      engagementInsufficient: "尚无排行榜经验快照",
      engagementNotApplicable: "已有公会 · 不判断",
      engagementEvidenceLeaderboard: "推测出在游玩",
      leaderboardCaptured: "记录排行榜",
      noGuildActivityUnrecorded: "无公会 · 在线数据无记录",
      guildStatus: "公会状态",
      inviting: "邀请中",
      invited: "已邀请",
      inviteFailed: "邀请失败",
      unknown: "未确认",
      sortRecentView: "最近查看",
      sortRecentInvite: "最近邀请",
      sortName: "玩家名称",
      sortRank: "最佳排名",
      sortTotalLevel: "总等级最高",
      exportJson: "导出备份",
      exportCsv: "导出表格",
      importJson: "导入文件",
      importSocial: "粘贴好友数据",
      socialImportSource: "好友列表手动导入",
      socialObservedAt: "好友数据导入时间",
      socialImportHelp: "每行：名字｜总等级 1799｜隐藏｜55天前。也支持图标（无文字标签）、未显示及1年 16天前。超过14天离线标红；图标标绿，有效期14天。未提供公会信息，保留已有公会记录。相对天数以导入时间为基准，1年按365天计算。可将文本保存为.txt后导入。",
      socialImportInvalid: "数据格式错误，请检查每行四列、活动格式及重复名字。",
      clear: "清空记录",
      deletePlayer: "删除记录",
      filtersSection: "筛选",
      dataSection: "备份与数据",
      expandSection: "展开",
      collapseSection: "折叠",
      players: "候选人",
      observations: "查看记录",
      invites: "邀请记录",
      timeline: "时间线",
      emptyPlayers: "还没有记录。先在排行榜打开一名玩家的详细资料。",
      emptyTimeline: "选择一名玩家查看记录。",
      loadMoreHistory: "加载更早记录",
      allHistoryLoaded: "已显示全部记录",
      historyShown: "已显示",
      viewed: "查看资料",
      inviteAttempt: "提交邀请",
      guildNone: "无公会",
      guildUnknown: "公会未知",
      rank: "排名",
      checkedAt: "检查于",
      outcome: "结果",
      pending: "等待确认",
      sent: "邀请成功",
      already_in_guild: "玩家已有公会",
      already_invited: "已经邀请过",
      guild_full: "公会已满",
      mode_mismatch: "游戏模式不匹配",
      not_found: "玩家不存在",
      blocked: "无法邀请该玩家",
      rate_limited: "操作过于频繁",
      timeout: "服务器响应超时",
      ambiguous: "结果无法可靠关联",
      unknown_error: "未知错误",
      importTitle: "导入备份",
      importPreview: "导入预览",
      sourceCharacter: "来源角色",
      sourceSite: "来源站点",
      exportedAt: "导出时间",
      duplicate: "重复",
      merge: "智能合并",
      addOnly: "仅添加新数据",
      replace: "完全替换",
      confirmImport: "确认导入",
      cancel: "取消",
      importWarning: "来源角色或站点不同，请确认是否继续。",
      importSuccess: "导入完成",
      importFailed: "导入失败，现有数据没有改变。",
      invalidBackup: "备份文件格式或数据不正确。",
      confirmClear: "确定清空当前角色的全部招募记录吗？此操作不可撤销。",
      confirmDelete: "确定删除这名玩家及其全部查看和邀请记录吗？",
      waitIdentity: "等待识别角色",
      localOnly: "本地保存",
      language: "切换语言"
    },
    en: {
      guildDirectory: "Guild directory",
      guildDirectoryCount: "{count} guilds observed (deduplicated by ID)",
      guildDirectoryLoading: "Open the guild leaderboard to save observed guild IDs.",
      guildDirectoryHelp: "Counts only guilds returned by opened leaderboards; may not cover the whole server and may include disbanded guilds. Shared across characters on this site, preserved after refresh, and exported separately from character backups.",
      exportGuildDirectory: "Export guild ID list",
      guildDirectoryExportFailed: "Guild list export failed. Please try again.",
      invitePages: "Invite Assistant pages",
      recordsPage: "Records",
      unqueriedPage: "Pending",
      unqueriedSearch: "Search pending players",
      unqueriedRules: "Collection and query rules",
      unqueriedResultPinned: "Latest query: {name} (pinned)",
      unqueriedResultOutsideFilters: "Latest query: {name} (pinned outside current filters)",
      unqueriedHelp: "Collects players seen in non-Iron Cow chat and standard (including Steam) leaderboards; shows only never-viewed gray players while excluding known Iron Cow characters. System announcements appear first. Click a player to query without opening the game modal; removed on success or when the character name is not found.",
      unqueriedCount: "{count} pending · {shown} matching",
      unqueriedEmpty: "No matching pending players yet. Never-viewed gray players from non-Iron Cow chat or standard leaderboards appear here; known Iron Cow characters remain excluded.",
      unqueriedNoMatch: "No matching players. Try another name.",
      unqueriedPrevious: "Previous",
      unqueriedNext: "Next",
      unqueriedLeaderboard: "Leaderboard",
      unqueriedChat: "Chat",
      unqueriedSystemAnnouncement: "System announcement",
      unqueriedExisting: "Unqueried local record",
      unqueriedQuery: "Query profile",
      unqueriedQuerying: "Querying…",
      unqueriedTimeout: "Profile for {name} did not return yet; kept in list for retry.",
      rosterObserved: "Guild roster observation",
      rosterActivity: "Activity",
      rosterCombat: "Combat",
      rosterPresence: "Status",
      rosterActivityBlank: "Blank (no activity displayed)",
      presence_online: "Online",
      presence_offline: "Offline",
      presence_hidden: "Hidden",
      presence_unknown: "Unknown",
      currentVersion: "Current version",
      latestVersion: "Latest version",
      updateUnchecked: "Not checked",
      updateChecking: "Checking…",
      updateAvailable: "Update available",
      updateLatest: "Up to date",
      updateAhead: "Ahead of published version",
      updateFailed: "Check failed",
      checkUpdate: "Check updates",
      retryUpdate: "Retry",
      updateNow: "Update now",
      launcher: "邀请助手",
      sidebar: "邀请助手",
      title: "邀请助手",
      subtitle: "Leaderboard views and guild invitations",
      close: "Close",
      settings: "Settings",
      indicatorLocations: "Indicator locations",
      showOnLeaderboards: "Leaderboards",
      showInChat: "Chat",
      showInSocial: "Social lists",
      chatUnqueriedOnly: "Chat: show unqueried IDs only (one per ID)",
      chatUnqueriedOnlyHint: "Keeps the earliest message per player in the current chat list; hides after a successful query and restores all messages when disabled.",
      openProfile: "Open player profile",
      profileUnavailable: "The player's native name is not available on the current page.",
      profileQueryUnavailable: "Cannot request the profile. Check the game connection; refresh the game after first installing the script.",
      showUnviewedOnly: "Show unviewed players only",
      search: "Search players",
      allStatuses: "All statuses",
      allGuildStates: "All guild states",
      allActivityStates: "All profile presence states",
      allEngagementStates: "All play assessments",
      allCategories: "All leaderboards",
      allInviteOutcomes: "All invite outcomes",
      allFollowups: "All invitation follow-ups",
      followup_never_invited: "No invitation recorded",
      followup_not_sent: "Latest invitation not confirmed sent",
      followup_not_reviewed: "Sent · Not checked again",
      followup_still_none: "Sent · No guild when rechecked",
      followup_joined_own: "Later observed in recruiting guild",
      followup_joined_other: "Later observed in another guild",
      followup_joined_unknown: "Later observed with a guild",
      followupLabel: "Invitation follow-up",
      firstObservedMember: "First observed membership",
      recruitmentFilters: "Recruitment criteria",
      recentCandidates: "Find recent uninvited candidates",
      invitableCandidates: "Find invitable players",
      invitableCandidatesHelp: "Local records: no guild, observed playing in the last 7 days or inferred to be playing; exclude known Iron Cow characters and all invitation records (including failed and unconfirmed attempts), highest total level first.",
      recentOrInferredPlaying: "Recently playing or inferred active",
      neverSubmitted: "No invitation submitted",
      resetFilters: "Clear filters",
      growthDays: "Experience growth interval",
      growthAny: "Any growth history",
      growth7: "Growth between samples within 7 days",
      growth30: "Growth between samples within 30 days",
      guildDays: "Guild observation date",
      guildAny: "Any guild observation date",
      guild7: "Guild checked within 7 days",
      guild30: "Guild checked within 30 days",
      skill: "Skill",
      allSkills: "Any skill",
      minSkillLevel: "Minimum skill level",
      positiveInteger: "Enter a positive whole number, or leave blank for no limit.",
      maxRank: "Latest recorded rank at most",
      rankType: "Ranking leaderboard type",
      allRankTypes: "Any leaderboard type",
      matchReasons: "Matching evidence",
      growthRecorded: "Experience increased",
      filterHelp: "Both growth samples must fall within the selected interval. Levels, ranks and guild status use existing records; no profiles are requested automatically. Rank uses the latest record in each leaderboard series.",
      clearFilterHint: "No matches. Clear or relax your filters.",
      maintenance: "Check and tidy data",
      maintenanceTitle: "Tidy this character’s records",
      maintenanceHelp: "Only duplicate events are combined; actions at different times are kept. Identity and outcome conflicts are left for review. A full backup download starts before changes; keep the downloaded file for recovery.",
      maintenanceConfirm: "Back up and tidy records",
      maintenanceClean: "No duplicate records to combine.",
      maintenanceSuccess: "Records tidied. The backup download was started before changes.",
      maintenanceChanged: "The data or current character changed. Nothing was tidied. Close and check again.",
      maintenanceFailed: "Could not finish tidying. Retry and keep any downloaded backup.",
      maintenanceBusy: "Backing up and tidying this character’s records…",
      duplicateObservations: "Duplicate profile records to combine",
      duplicateInvites: "Duplicate invitations to combine",
      updatedInvites: "Invitation results to complete",
      identityConflicts: "Same-name identities needing review",
      eventConflicts: "Outcome conflicts kept for review",
      importConflictHelp: "Conflicting content with the same ID keeps the local version; conflicting outcomes with different IDs keep both records.",
      allTime: "All time",
      last7Days: "Last 7 days",
      last30Days: "Last 30 days",
      last90Days: "Last 90 days",
      noGuild: "No guild",
      hasGuild: "Has guild",
      ironCowCharacter: "Iron Cow character",
      ownGuild: "Your guild member",
      notChecked: "Not checked",
      activityWork: "Activity shown",
      activityOffline: "Offline",
      activityNone: "None",
      activityUnrecorded: "Not recorded",
      playingNow: "Playing now",
      engagementOnline: "Inferred to be playing",
      engagementOffline: "Offline (no evidence of continued play)",
      engagementInsufficient: "No leaderboard experience snapshot yet",
      engagementNotApplicable: "In a guild · not assessed",
      engagementEvidenceLeaderboard: "Inferred to be playing",
      leaderboardCaptured: "Leaderboard captured",
      noGuildActivityUnrecorded: "No guild · Activity not recorded",
      guildStatus: "Guild status",
      inviting: "Invitation pending",
      invited: "Invited",
      inviteFailed: "Invite failed",
      unknown: "Unconfirmed",
      sortRecentView: "Recently viewed",
      sortRecentInvite: "Recently invited",
      sortName: "Player name",
      sortRank: "Best rank",
      sortTotalLevel: "Highest total level",
      exportJson: "Export full backup",
      exportCsv: "Export CSV",
      importJson: "Import backup",
      importSocial: "Paste friend data",
      socialImportSource: "Manual friend-list import",
      socialObservedAt: "Friend data import time",
      socialImportHelp: "One line per player: Name｜总等级 1799｜隐藏｜55天前. Also supports 图标（无文字标签）, 未显示, and 1年 16天前. Offline over 14 days marks red; activity icon marks green for 14 days. Existing guild records are preserved.",
      socialImportInvalid: "Invalid format. Check four columns per line, activity format, and duplicate names.",
      clear: "Clear this character",
      deletePlayer: "Delete this player's records",
      filtersSection: "Filters",
      dataSection: "Backup & data",
      expandSection: "Expand",
      collapseSection: "Collapse",
      players: "Candidates",
      observations: "Views",
      invites: "Invites",
      timeline: "Timeline",
      emptyPlayers: "No records yet. Open a player's profile from a leaderboard.",
      emptyTimeline: "Select a player to see the complete timeline.",
      loadMoreHistory: "Load older records",
      allHistoryLoaded: "All records loaded",
      historyShown: "Shown",
      viewed: "Viewed profile",
      inviteAttempt: "Invitation submitted",
      guildNone: "No guild",
      guildUnknown: "Guild unknown",
      rank: "Rank",
      checkedAt: "Checked",
      outcome: "Result",
      pending: "Awaiting confirmation",
      sent: "Invite sent",
      already_in_guild: "Player already has a guild",
      already_invited: "Already invited",
      guild_full: "Guild is full",
      mode_mismatch: "Game mode mismatch",
      not_found: "Player not found",
      blocked: "Cannot invite this player",
      rate_limited: "Too many requests",
      timeout: "Server response timed out",
      ambiguous: "Result could not be correlated reliably",
      unknown_error: "Unknown error",
      importTitle: "Import backup",
      importPreview: "Import preview",
      sourceCharacter: "Source character",
      sourceSite: "Source site",
      exportedAt: "Exported at",
      duplicate: "Duplicate",
      merge: "Smart merge",
      addOnly: "Add new data only",
      replace: "Replace all",
      confirmImport: "Import",
      cancel: "Cancel",
      importWarning: "This backup is from another character or site. Confirm before continuing.",
      importSuccess: "Import complete",
      importFailed: "Import failed. Existing data was not changed.",
      invalidBackup: "The backup format or data is invalid.",
      confirmClear: "Clear all recruitment records for this character? This cannot be undone.",
      confirmDelete: "Delete this player and all related view and invite records?",
      waitIdentity: "Waiting for the game to identify this character. Refresh the game after first install.",
      localOnly: "Data stays in this browser",
      language: "Switch language"
    }
  };

  const leaderboardCategoryOrder = Object.freeze([
    "total_level",
    "milking",
    "foraging",
    "woodcutting",
    "cheesesmithing",
    "crafting",
    "tailoring",
    "cooking",
    "brewing",
    "alchemy",
    "enhancing",
    "stamina",
    "intelligence",
    "attack",
    "defense",
    "melee",
    "ranged",
    "magic",
    "task_points",
    "labyrinth_points",
    "labyrinth_depth",
    "collection_points",
    "bestiary_points",
    "fame_points",
    "guild",
    "guild_buildings",
    "guild_shrines",
    "guild_points",
    "guild_weekly_points",
    "guild_weekly_trial"
  ]);
  const leaderboardCategoryOrderIndex = new Map(
    leaderboardCategoryOrder.map((category, index) => [category, index])
  );

  const leaderboardCategoryNames = Object.freeze({
    zh: Object.freeze({
      total_level: "总等级",
      milking: "挤奶",
      foraging: "采摘",
      woodcutting: "伐木",
      cheesesmithing: "奶酪锻造",
      crafting: "制作",
      tailoring: "缝纫",
      cooking: "烹饪",
      brewing: "冲泡",
      alchemy: "炼金",
      enhancing: "强化",
      stamina: "耐力",
      intelligence: "智力",
      attack: "攻击",
      defense: "防御",
      melee: "近战",
      ranged: "远程",
      magic: "魔法",
      task_points: "任务积分",
      labyrinth_points: "迷宫积分",
      labyrinth_depth: "迷宫深度",
      collection_points: "收藏积分",
      bestiary_points: "图鉴积分",
      fame_points: "名望积分",
      guild: "公会等级",
      guild_buildings: "公会建筑",
      guild_shrines: "公会神殿",
      guild_points: "公会点数",
      guild_weekly_points: "公会每周点数",
      guild_weekly_trial: "公会每周试炼"
    }),
    en: Object.freeze({
      total_level: "Total Level",
      milking: "Milking",
      foraging: "Foraging",
      woodcutting: "Woodcutting",
      cheesesmithing: "Cheesesmithing",
      crafting: "Crafting",
      tailoring: "Tailoring",
      cooking: "Cooking",
      brewing: "Brewing",
      alchemy: "Alchemy",
      enhancing: "Enhancing",
      stamina: "Stamina",
      intelligence: "Intelligence",
      attack: "Attack",
      defense: "Defense",
      melee: "Melee",
      ranged: "Ranged",
      magic: "Magic",
      task_points: "Task Points",
      labyrinth_points: "Labyrinth Points",
      labyrinth_depth: "Labyrinth Depth",
      collection_points: "Collection Points",
      bestiary_points: "Bestiary Points",
      fame_points: "Fame Points",
      guild: "Level",
      guild_buildings: "Buildings",
      guild_shrines: "Shrines",
      guild_points: "Guild Points",
      guild_weekly_points: "Weekly Points",
      guild_weekly_trial: "Weekly Trials"
    })
  });

  const guildRoleNames = Object.freeze({
    zh: Object.freeze({
      leader: "会长",
      general: "将军",
      officer: "官员",
      member: "成员",
      applicant: "申请者",
      invited: "已邀请"
    }),
    en: Object.freeze({
      leader: "Leader",
      general: "General",
      officer: "Officer",
      member: "Member",
      applicant: "Applicant",
      invited: "Invited"
    })
  });

  const leaderboardTypeNames = Object.freeze({
    zh: Object.freeze({
      standard: "标准",
      steam_standard: "标准（Steam）",
      ironman: "铁牛模式",
      steam_ironman: "铁牛模式",
      ironcow: "铁牛模式",
      steam_ironcow: "铁牛模式"
    }),
    en: Object.freeze({
      standard: "Standard",
      steam_standard: "Standard (Steam)",
      ironman: "Iron Cow",
      steam_ironman: "Iron Cow",
      ironcow: "Iron Cow",
      steam_ironcow: "Iron Cow"
    })
  });

  const ACTIVITY_STATE_KEYS = Object.freeze({
    work: "activityWork",
    offline: "activityOffline",
    none: "activityNone",
    unrecorded: "activityUnrecorded"
  });

  const ENGAGEMENT_STATE_KEYS = Object.freeze({
    online: "engagementOnline",
    offline: "engagementOffline",
    insufficient: "engagementInsufficient",
    not_applicable: "engagementNotApplicable"
  });

  const ZH_CHAT_CHANNEL_NAMES = Object.freeze({
    chinese: "中文频道",
    general: "综合频道",
    guild: "公会频道",
    whisper: "私聊",
    party: "队伍频道",
    moderator: "管理员频道",
    trade: "交易频道",
    recruitment: "招募频道",
    help: "帮助频道",
    english: "英文频道"
  });

  function normalizedLanguage(value) {
    return String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  function detectLanguage() {
    try {
      const stored = root.localStorage?.getItem("i18nextLng");
      if (stored) return normalizedLanguage(stored);
    } catch (_error) {
      // The visible game language is used when localStorage is unavailable.
    }
    const tabLabels = Array.from(root.document?.querySelectorAll?.('[role="tab"]') || [])
      .map((tab) =>
        app.sidebarIntegration?.normalizedLabel
          ? app.sidebarIntegration.normalizedLabel(tab)
          : String(tab.textContent ?? tab.innerText ?? "").trim()
      );
    const sidebarLanguage = app.sidebarIntegration?.sidebarLocale?.(tabLabels);
    if (sidebarLanguage) return sidebarLanguage;
    return normalizedLanguage(root.document?.documentElement?.lang || root.navigator?.language);
  }

  function categoryName(hrid, language) {
    const key = String(hrid || "").trim();
    if (!key) return "?";
    return leaderboardCategoryNames[normalizedLanguage(language)][key] || key;
  }

  function sortLeaderboardCategories(values) {
    return Array.from(values || []).sort((left, right) => {
      const leftIndex = leaderboardCategoryOrderIndex.get(left) ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = leaderboardCategoryOrderIndex.get(right) ?? Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    });
  }

  function mappedName(dictionary, value, language) {
    const key = String(value || "").trim().toLowerCase();
    if (!key) return "";
    return dictionary[normalizedLanguage(language)][key] || String(value);
  }

  function createI18n(initialLanguage) {
    let language = initialLanguage === "zh" || initialLanguage === "en" ? initialLanguage : detectLanguage();
    return {
      get language() {
        return language;
      },
      setLanguage(next) {
        language = normalizedLanguage(next);
      },
      t(key) {
        return messages[language][key] || messages.zh[key] || messages.en[key] || key;
      },
      category(hrid) {
        return categoryName(hrid, language);
      },
      sortCategories(values) {
        return sortLeaderboardCategories(values);
      },
      guildRole(value) {
        return mappedName(guildRoleNames, value, language);
      },
      activityState(value) {
        const key = ACTIVITY_STATE_KEYS[value] || "activityUnrecorded";
        return messages[language][key] || messages.zh[key] || key;
      },
      engagementState(value) {
        const key = ENGAGEMENT_STATE_KEYS[value] || "unknown";
        return messages[language][key] || messages.zh[key] || key;
      },
      evidence(item) {
        if (!item) return "";
        return item.source === "leaderboard" ? messages[language].engagementEvidenceLeaderboard : "";
      },
      chatChannel(value) {
        const key = String(value || "").replace(/^\/chat_channel_types\//, "");
        return (language === "zh" ? ZH_CHAT_CHANNEL_NAMES[key] : null) || key;
      },
      leaderboardType(value) {
        return mappedName(leaderboardTypeNames, value, language);
      },
      summary(counts) {
        if (language === "zh") {
          return `${counts.players} 位候选 · ${counts.leaderboardCaptures || 0} 次榜单 · ${counts.observations} 次查看 · ${counts.invites} 次邀请`;
        }
        return `${counts.players} candidates · ${counts.leaderboardCaptures || 0} captures · ${counts.observations} views · ${counts.invites} invites`;
      },
      duplicateCount(count) {
        return language === "zh" ? `${messages.zh.duplicate} ${i18nNumber(count)} 条` : `${i18nNumber(count)} duplicate`;
      }
    };
  }

  function i18nNumber(value) {
    return Number.isFinite(Number(value)) ? String(Number(value)) : "0";
  }

  app.localization = Object.freeze({
    messages,
    leaderboardCategoryOrder,
    leaderboardCategoryNames,
    guildRoleNames,
    leaderboardTypeNames,
    normalizedLanguage,
    detectLanguage,
    categoryName,
    sortLeaderboardCategories,
    createI18n
  });
})(globalThis);

// ---- src/bridge.js ----
(function initBridge(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});

  function pageBridgeInstaller(options) {
    "use strict";

    if (window[options.marker]) return;
    Object.defineProperty(window, options.marker, { value: true, configurable: true });

    const NativeWebSocket = window.WebSocket;
    if (typeof NativeWebSocket !== "function") return;
    const observed = new Set(options.observedTypes);
    const observedPattern = observed.size
      ? new RegExp(`"type"\\s*:\\s*"(?:${[...observed].map((type) => String(type).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})"`)
      : null;
    const officialHost = /^api(?:-test)?\.milkywayidle(?:cn)?\.com$/i;
    const sockets = new Set();

    function isOfficial(url) {
      try {
        const parsed = new URL(String(url), location.href);
        return parsed.protocol === "wss:" && officialHost.test(parsed.hostname);
      } catch (_error) {
        return false;
      }
    }

    function asObject(value) {
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    }

    function cleanVariables(value) {
      if (!Array.isArray(value)) return [];
      return value.slice(0, 20).map((entry) => ({
        name: typeof entry?.name === "string" ? entry.name : "",
        data:
          typeof entry?.data === "string" || typeof entry?.data === "number"
            ? entry.data
            : ""
      }));
    }

    function numberOrNull(value) {
      if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    }

    function characterIdFromProfile(profile) {
      const sharable = asObject(profile.sharableCharacter);
      const direct = numberOrNull(sharable.id ?? sharable.characterId ?? profile.characterId ?? profile.characterID);
      if (direct !== null) return direct;
      const skills = Array.isArray(profile.characterSkills)
        ? profile.characterSkills
        : Object.values(asObject(profile.characterSkills));
      return numberOrNull(skills[0]?.characterID ?? skills[0]?.characterId);
    }

    function profileActivityState(sharable) {
      const actionType = typeof sharable.actionType === "string" ? sharable.actionType.trim() : "";
      if (actionType) return "work";
      if (sharable.hideOnlineStatus === true) return "none";
      if (sharable.isOnline === false) return "offline";
      return "none";
    }

    function listFrom(value) {
      if (Array.isArray(value)) return value;
      const object = asObject(value);
      return Object.entries(object).map(([mapKey, entry]) => ({ mapKey, ...asObject(entry) }));
    }

    function firstString(entry, keys, fallback = "") {
      for (const key of keys) {
        if (typeof entry?.[key] === "string" && entry[key]) return entry[key];
      }
      return fallback;
    }

    function sanitizeSkills(value) {
      if (value == null) return null;
      return listFrom(value).map((entry) => ({
        skillHrid: firstString(entry, ["skillHrid", "skillHRID", "hrid"], entry.mapKey || ""),
        level: numberOrNull(entry.level),
        experience: numberOrNull(entry.experience)
      })).filter((entry) => entry.skillHrid);
    }

    function sanitizeAchievements(value) {
      if (value == null) return null;
      return listFrom(value).map((entry) => ({
        achievementHrid: firstString(entry, ["achievementHrid", "achievementHRID", "hrid"], entry.mapKey || ""),
        progress: numberOrNull(entry.progress ?? entry.currentValue ?? entry.value),
        completed: entry.completed === true || entry.isCompleted === true || entry.completedAt != null
          ? true
          : entry.completed === false || entry.isCompleted === false
            ? false
            : null
      })).filter((entry) => entry.achievementHrid);
    }

    function sanitizeEquipment(value) {
      if (value == null) return null;
      return listFrom(value).map((entry) => ({
        slotHrid: firstString(entry, ["slotHrid", "slotHRID", "slot"], entry.mapKey || ""),
        itemHrid: firstString(entry, ["itemHrid", "itemHRID", "hrid"]),
        enhancementLevel: numberOrNull(entry.enhancementLevel ?? entry.level)
      })).filter((entry) => entry.slotHrid || entry.itemHrid);
    }

    function sanitizeAbilities(value) {
      if (value == null) return null;
      return listFrom(value).map((entry) => ({
        slotNumber: numberOrNull(entry.slotNumber ?? entry.mapKey),
        abilityHrid: firstString(entry, ["abilityHrid", "abilityHRID", "hrid"]),
        level: numberOrNull(entry.level),
        experience: numberOrNull(entry.experience)
      })).filter((entry) => entry.abilityHrid || entry.slotNumber !== null);
    }

    function sanitizeHouseRooms(value) {
      if (value == null) return null;
      return listFrom(value).map((entry) => ({
        roomHrid: firstString(entry, ["roomHrid", "roomHRID", "hrid"], entry.mapKey || ""),
        level: numberOrNull(entry.level)
      })).filter((entry) => entry.roomHrid);
    }

    function profileSnapshots(profile, sharable) {
      const skills = sanitizeSkills(profile.characterSkills);
      const totalSkill = skills?.find((entry) => /(?:^|\/)total_level$/i.test(entry.skillHrid)) || null;
      const achievements = sanitizeAchievements(profile.characterAchievements);
      const completedAchievements = achievements?.some((entry) => entry.completed !== null)
        ? achievements.filter((entry) => entry.completed).length
        : numberOrNull(profile.achievementsCompleted ?? profile.completedAchievementCount);
      const actionType = typeof sharable.actionType === "string" && sharable.actionType.trim()
        ? sharable.actionType.trim()
        : null;
      let presenceState = "unknown";
      if (sharable.isOnline === true) presenceState = "online";
      else if (sharable.hideOnlineStatus === true) presenceState = "hidden";
      else if (sharable.isOnline === false) presenceState = "offline";
      return {
        presenceSnapshot: { state: presenceState, actionType },
        progressSnapshot: {
          metrics: {
            totalLevel: numberOrNull(totalSkill?.level ?? profile.totalLevel),
            totalExperience: numberOrNull(totalSkill?.experience ?? profile.totalExperience),
            combatLevel: numberOrNull(profile.combatLevel),
            achievementsCompleted: completedAchievements,
            achievementsObservedTotal: achievements ? achievements.length : null,
            totalTaskPoints: numberOrNull(profile.totalTaskPoints),
            labyrinthPoints: numberOrNull(profile.labyrinthPoints),
            labyrinthHighestFloor: numberOrNull(profile.labyrinthHighestFloor),
            labyrinthHighestFloorRooms: numberOrNull(profile.labyrinthHighestFloorRooms),
            collectionPoints: numberOrNull(profile.collectionPoints),
            bestiaryPoints: numberOrNull(profile.bestiaryPoints),
            famePoints: numberOrNull(profile.famePoints)
          },
          skills,
          achievements,
          equipment: sanitizeEquipment(profile.wearableItemMap),
          equippedAbilities: sanitizeAbilities(profile.equippedAbilities),
          houseRooms: sanitizeHouseRooms(profile.characterHouseRoomMap)
        }
      };
    }

    function sanitizeLeaderboardRows(rows, isGuild = false) {
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        rank: numberOrNull(row?.rank),
        name: typeof row?.name === "string" ? row.name : "",
        characterId: numberOrNull(row?.characterId ?? row?.characterID),
        ...(isGuild ? { guildId: ["number", "string"].includes(typeof (row?.id ?? row?.guildId))
          ? numberOrNull(row?.id ?? row?.guildId) : null } : {}),
        value1: row?.value1 ?? null,
        value2: row?.value2 ?? null
      }));
    }

    function sanitizeGuildCharacters(message) {
      const characterMap = asObject(message.guildCharacterMap);
      const sharableMap = asObject(message.guildSharableCharacterMap);
      const result = [];
      for (const [id, guildCharacter] of Object.entries(characterMap)) {
        const sharable = asObject(sharableMap[id]);
        result.push({
          characterId: numberOrNull(id),
          name: typeof sharable.name === "string" ? sharable.name : "",
          status: typeof guildCharacter?.status === "string" ? guildCharacter.status : "",
          role: typeof guildCharacter?.role === "string" ? guildCharacter.role : "",
          joinTime: guildCharacter?.joinTime || null
        });
      }
      return result;
    }

    // Only identity fields cross the bridge; never retain chat text or links.
    function chatPlayers(messages, channel = "") {
      const players = [];
      for (const message of Array.isArray(messages) ? messages : []) {
        const chan = message?.chan || channel;
        if (/^\/chat_channel_types\/(?:(?:steam|legacy)_)?(?:ironman|ironcow)$/.test(channel) ||
          /^\/chat_channel_types\/(?:(?:steam|legacy)_)?(?:ironman|ironcow)$/.test(chan) ||
          typeof chan !== "string" || !/^\/chat_channel_types\/[a-z_]+$/.test(chan)) continue;
        const add = (name, id, systemAnnouncement = false, gameMode = null) => {
          if (typeof name !== "string" || !name.trim() || name.trim().length > 64) return;
          const characterId = id != null && Number.isSafeInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
          players.push({ name: name.trim(), characterId, channel: chan,
            ...(["standard", "ironcow", "legacy_ironcow"].includes(gameMode) ? { gameMode } : {}),
            ...(systemAnnouncement ? { systemAnnouncement: true } : {}) });
        };
        if (!message.isSystemMessage && !message.isModMessage) add(message.sName, message.cId, false, message.gm);
        if (chan === "/chat_channel_types/whisper") add(message.rName, message.rId);
        if (message.isSystemMessage && ["systemChatMessage.characterLeveledUp", "systemChatMessage.communityBuffAdded"].includes(message.m)) {
          try {
            const metadata = typeof message.systemMetadata === "string"
              ? JSON.parse(message.systemMetadata) : asObject(message.systemMetadata);
            add(metadata?.name, null, true);
          } catch (_error) { /* Malformed announcements contain no usable identity. */ }
        }
      }
      return players;
    }

    function sanitize(message) {
      const type = typeof message?.type === "string" ? message.type : "";
      if (!observed.has(type)) return null;
      if (type === "chat_message_received" || type === "chat_message_updated") {
        return { type, players: chatPlayers([asObject(message.message)]) };
      }
      if (type === "get_leaderboard") {
        const data = asObject(message.getLeaderboardData);
        return {
          type,
          leaderboardType: data.leaderboardType || null,
          leaderboardCategory: data.leaderboardCategory || null,
          guildTypeFilter: data.guildTypeFilter || "all",
          gameModeFilter: data.gameModeFilter || "all",
          trialFilter: data.trialFilter || "all"
        };
      }
      if (type === "leaderboard_updated") {
        const leaderboard = asObject(message.leaderboard);
        const isGuild = /(^|[\/_])guild(?:$|[\/_])/i.test(String(leaderboard.type || message.leaderboardType || ""));
        const responseFiltersKnown = ["guildTypeFilter", "gameModeFilter", "trialFilter"]
          .some((key) => message[key] != null || leaderboard[key] != null);
        return {
          type,
          leaderboardType: leaderboard.type || message.leaderboardType || null,
          leaderboardCategory: leaderboard.category || message.leaderboardCategory || null,
          guildTypeFilter: message.guildTypeFilter || leaderboard.guildTypeFilter || "all",
          gameModeFilter: message.gameModeFilter || leaderboard.gameModeFilter || "all",
          trialFilter: message.trialFilter || leaderboard.trialFilter || "all",
          filtersKnown: responseFiltersKnown,
          leaderboardRevision: Number(message.leaderboardRevision || 0),
          columnNames: Array.isArray(leaderboard.columnNames || message.columnNames)
            ? (leaderboard.columnNames || message.columnNames).slice(0, 4).map((value) => String(value || ""))
            : [],
          rows: (() => {
            const personalRow = isGuild ? (message.personalRow || leaderboard.personalRow) : null;
            return sanitizeLeaderboardRows(leaderboard.rows || message.rows, isGuild).concat(
              personalRow ? sanitizeLeaderboardRows([personalRow], true) : []
            );
          })()
        };
      }
      if (type === "view_profile") {
        return {
          type,
          characterName: message.viewProfileData?.characterName || message.characterName || ""
        };
      }
      if (type === "profile_shared") {
        const profile = asObject(message.profile || message.profileSharedData || message.profileData);
        const sharable = asObject(profile.sharableCharacter);
        const snapshots = profileSnapshots(profile, sharable);
        return {
          type,
          profile: {
            name: sharable.name || profile.characterName || profile.name || "",
            characterId: characterIdFromProfile(profile),
            gameMode: ["standard", "ironcow", "legacy_ironcow"].includes(sharable.gameMode) ? sharable.gameMode : null,
            guildId: profile.guildId ?? null,
            guildName: profile.guildName ?? null,
            guildRole: profile.guildRole ?? null,
            activityState: profileActivityState(sharable),
            presenceSnapshot: snapshots.presenceSnapshot,
            progressSnapshot: snapshots.progressSnapshot
          }
        };
      }
      if (type === "send_guild_invite") {
        return {
          type,
          characterName: message.sendGuildInviteData?.characterName || message.characterName || ""
        };
      }
      if (type === "info" || type === "error") {
        return {
          type,
          messageKey: message.message || message.messageKey || "",
          variables: cleanVariables(message.variables || message.messageVariables)
        };
      }
      if (type === "guild_characters_updated") {
        return {
          type,
          guildId: message.guildId ?? message.guild?.id ?? null,
          guildName: message.guildName ?? message.guild?.name ?? null,
          characters: sanitizeGuildCharacters(message)
        };
      }
      if (type === "init_character_data") {
        const characterData = asObject(message.characterData);
        const character = asObject(characterData.character || message.character);
        const guild = asObject(characterData.guild || message.guild);
        return {
          type,
          character: {
            id: character.id ?? character.characterId ?? characterData.characterId ?? null,
            name: character.name ?? characterData.characterName ?? "",
            guildId: guild.id ?? characterData.guildId ?? null,
            guildName: guild.name ?? characterData.guildName ?? null
          },
          chatPlayers: [
            ...Object.entries(asObject(characterData.chatHistoryByChannelMap || message.chatHistoryByChannelMap))
              .flatMap(([channel, messages]) => chatPlayers(messages, channel)),
            ...chatPlayers(characterData.whisperChatHistory || message.whisperChatHistory, "/chat_channel_types/whisper"),
            ...chatPlayers(characterData.partyChatHistory || message.partyChatHistory, "/chat_channel_types/party"),
            ...chatPlayers(characterData.guildChatHistory || message.guildChatHistory, "/chat_channel_types/guild"),
            ...chatPlayers(characterData.moderatorChatHistory || message.moderatorChatHistory, "/chat_channel_types/moderator")
          ],
          characters: sanitizeGuildCharacters(characterData)
        };
      }
      return { type };
    }

    function publish(direction, raw, capturedAt) {
      if (typeof raw !== "string" || !observedPattern || !observedPattern.test(raw)) return;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_error) {
        return;
      }
      const message = sanitize(parsed);
      if (!message) return;
      const at = typeof capturedAt === "string" && Number.isFinite(Date.parse(capturedAt))
        ? capturedAt
        : new Date().toISOString();
      const envelope = JSON.stringify({ direction, at, message });
      window.dispatchEvent(new CustomEvent(options.eventName, { detail: envelope }));
    }

    function observe(socket, url) {
      if (!isOfficial(url) || socket.__mwiGitObserved) return socket;
      Object.defineProperty(socket, "__mwiGitObserved", { value: true });
      sockets.add(socket);
      const originalSend = socket.send;
      socket.send = function trackedSend(data) {
        const result = originalSend.apply(this, arguments);
        publish("out", data);
        return result;
      };
      socket.addEventListener("message", (event) => publish("in", event.data));
      socket.addEventListener("close", () => sockets.delete(socket), { once: true });
      return socket;
    }

    function handleProfileRequest(event) {
      let request = null;
      try {
        request = JSON.parse(typeof event?.detail === "string" ? event.detail : "");
      } catch (_error) {
        return;
      }
      const requestId = typeof request?.requestId === "string" ? request.requestId : "";
      const name = typeof request?.characterName === "string" ? request.characterName.trim() : "";
      if (!requestId || requestId.length > 128) return;
      if (!name || name.length > 64) return;
      let accepted = false;
      const socket = [...sockets].reverse().find((candidate) => candidate?.readyState === NativeWebSocket.OPEN);
      if (socket) {
        try {
          socket.send(JSON.stringify({ type: "view_profile", viewProfileData: { characterName: name } }));
          accepted = true;
        } catch (_error) {
          accepted = false;
        }
      }
      window.dispatchEvent(new CustomEvent(options.responseEvent, {
        detail: JSON.stringify({ requestId, accepted })
      }));
    }

    if (typeof window.addEventListener === "function") {
      window.addEventListener(options.requestEvent, handleProfileRequest);
    }

    function WrappedWebSocket(url, protocols) {
      const socket = arguments.length > 1 ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
      return observe(socket, url);
    }

    Object.setPrototypeOf(WrappedWebSocket, NativeWebSocket);
    WrappedWebSocket.prototype = NativeWebSocket.prototype;
    for (const key of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
      Object.defineProperty(WrappedWebSocket, key, { value: NativeWebSocket[key] });
    }
    window.WebSocket = WrappedWebSocket;

    // The development loader starts before the asynchronous runtime. Adopt
    // sockets and replay relevant frames captured during that small gap.
    const developmentBridge = window.__mwiGitDevBridgeV1;
    if (developmentBridge && typeof developmentBridge === "object") {
      const devSockets = Array.isArray(developmentBridge.sockets) ? [...developmentBridge.sockets] : [];
      const frames = Array.isArray(developmentBridge.frames) ? [...developmentBridge.frames] : [];
      developmentBridge.active = false;
      for (const socket of devSockets) observe(socket, socket?.url);
      for (const frame of frames) publish(frame?.direction, frame?.data, frame?.at);
      developmentBridge.frames.length = 0;
      developmentBridge.sockets.length = 0;
    }

    function dispose() {
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener(options.requestEvent, handleProfileRequest);
      }
      sockets.clear();
      if (window.WebSocket === WrappedWebSocket) window.WebSocket = NativeWebSocket;
      delete window[options.marker];
    }
    return dispose;
  }

  function source() {
    return `(${pageBridgeInstaller.toString()})(${JSON.stringify({
      marker: app.config.bridgeMarker,
      eventName: app.config.bridgeEvent,
      observedTypes: app.config.observedTypes,
      requestEvent: app.config.bridgeRequestEvent,
      responseEvent: app.config.bridgeResponseEvent
    })});`;
  }

  let profileRequestSequence = 0;

  function requestProfile(name) {
    const characterName = typeof name === "string" ? name.trim() : "";
    if (
      !characterName ||
      characterName.length > 64 ||
      typeof root.CustomEvent !== "function" ||
      typeof root.addEventListener !== "function" ||
      typeof root.removeEventListener !== "function"
    ) return false;
    return sendRequest({ characterName });
  }

  function sendRequest(payload) {
    profileRequestSequence += 1;
    const requestId = `${Date.now().toString(36)}:${profileRequestSequence.toString(36)}`;
    let accepted = false;
    function handleResponse(event) {
      try {
        const response = JSON.parse(typeof event?.detail === "string" ? event.detail : "");
        if (response?.requestId === requestId) accepted = response.accepted === true;
      } catch (_error) {
        // Cross-context acknowledgements must be valid JSON strings.
      }
    }
    root.addEventListener(app.config.bridgeResponseEvent, handleResponse);
    try {
      root.dispatchEvent(new root.CustomEvent(app.config.bridgeRequestEvent, {
        detail: JSON.stringify({ requestId, ...payload })
      }));
    } finally {
      root.removeEventListener(app.config.bridgeResponseEvent, handleResponse);
    }
    return accepted;
  }

  function inject() {
    const code = source();
    const addElement = typeof GM_addElement === "function" ? GM_addElement : root.GM_addElement;
    if (typeof addElement === "function") {
      addElement("script", { textContent: code });
      return true;
    }
    const script = root.document.createElement("script");
    script.textContent = code;
    (root.document.documentElement || root.document.head).append(script);
    script.remove();
    return true;
  }

  app.bridge = Object.freeze({ pageBridgeInstaller, source, inject, requestProfile });
})(globalThis);

// ---- src/runtime/game-protocol.js ----
(function initGameProtocol(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;

  function parseEnvelope(detail) {
    let envelope = detail;
    if (typeof detail === "string") {
      try {
        envelope = JSON.parse(detail);
      } catch (_error) {
        return null;
      }
    }
    if (!envelope || (envelope.direction !== "in" && envelope.direction !== "out")) return null;
    if (!core.isIsoDate(envelope.at) || !envelope.message || typeof envelope.message.type !== "string") return null;
    return envelope;
  }

  function variableName(variables) {
    if (!Array.isArray(variables)) return "";
    const preferred = variables.find((entry) => /^(name|characterName|playerName)$/i.test(entry?.name));
    const fallback = variables.find((entry) => typeof entry?.data === "string");
    return String((preferred || fallback)?.data || "").trim();
  }

  function toDomainEvent(detail) {
    const envelope = parseEnvelope(detail);
    if (!envelope) return null;
    const { direction, at, message } = envelope;
    const type = message.type;

    if (direction === "in" && ["chat_message_received", "chat_message_updated"].includes(type)) {
      return { kind: "chat_players", at, players: Array.isArray(message.players) ? message.players : [] };
    }
    if (direction === "out" && type === "get_leaderboard") {
      return {
        kind: "leaderboard_requested",
        at,
        leaderboard: {
          typeHrid: message.leaderboardType,
          categoryHrid: message.leaderboardCategory,
          filters: {
            guildType: message.guildTypeFilter || "all",
            gameMode: message.gameModeFilter || "all",
            trial: message.trialFilter || "all"
          }
        }
      };
    }
    if (direction === "in" && type === "leaderboard_updated") {
      return {
        kind: "leaderboard_snapshot",
        at,
        leaderboard: {
          typeHrid: message.leaderboardType,
          categoryHrid: message.leaderboardCategory,
          filters: {
            guildType: message.guildTypeFilter || "all",
            gameMode: message.gameModeFilter || "all",
            trial: message.trialFilter || "all"
          },
          filtersKnown: message.filtersKnown !== false,
          revision: Number(message.leaderboardRevision || 0),
          capturedAt: at,
          columnNames: Array.isArray(message.columnNames) ? message.columnNames.slice(0, 4) : [],
          rows: Array.isArray(message.rows)
            ? message.rows.filter((row) => row && ((typeof row.name === "string" && row.name.trim()) || row.guildId != null))
            : []
        }
      };
    }
    if (direction === "out" && type === "view_profile") {
      const name = String(message.characterName || "").trim();
      return name ? { kind: "profile_requested", at, name } : null;
    }
    if (direction === "in" && type === "profile_shared") {
      const profile = message.profile || {};
      const name = String(profile.name || "").trim();
      return name ? { kind: "profile_received", at, profile: { ...profile, name } } : null;
    }
    if (direction === "out" && type === "send_guild_invite") {
      const name = String(message.characterName || "").trim();
      return name ? { kind: "invite_attempted", at, name } : null;
    }
    if (direction === "in" && type === "info" && message.messageKey === "infoNotification.guildInviteSent") {
      return { kind: "invite_succeeded", at, name: variableName(message.variables), correlation: "info" };
    }
    if (direction === "in" && type === "error") {
      return {
        kind: "request_failed",
        at,
        name: variableName(message.variables),
        errorKey: message.messageKey || "",
        outcome: core.outcomeFromErrorKey(message.messageKey)
      };
    }
    if (direction === "in" && type === "guild_characters_updated") {
      return {
        kind: "guild_characters",
        at,
        guildId: core.nullableNumber(message.guildId),
        guildName: typeof message.guildName === "string" ? message.guildName : null,
        characters: Array.isArray(message.characters) ? message.characters : []
      };
    }
    if (direction === "in" && type === "init_character_data") {
      const character = message.character || {};
      const id = core.nullableNumber(character.id);
      const name = String(character.name || "").trim();
      if (id === null || !name) return null;
      return {
        kind: "identity",
        at,
        identity: {
          hostname: root.location?.hostname || "unknown",
          characterId: id,
          characterName: name,
          guildId: core.nullableNumber(character.guildId),
          guildName: typeof character.guildName === "string" ? character.guildName : null
        },
        chatPlayers: Array.isArray(message.chatPlayers) ? message.chatPlayers : [],
        guildCharacters: Array.isArray(message.characters) ? message.characters : []
      };
    }
    return null;
  }

  app.gameProtocol = Object.freeze({ parseEnvelope, variableName, toDomainEvent });
})(globalThis);

// ---- src/runtime/context-tracker.js ----
(function initContextTracker(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;

  function createContextTracker(options = {}) {
    const config = app.config;
    const randomUUID = options.randomUUID;
    let identity = options.identity || null;
    let leaderboard = null;
    let profileTarget = null;
    const pendingLeaderboards = [];
    const pendingProfiles = [];
    const pendingInvites = [];
    const recentProfiles = new Map();

    function prune(now) {
      const resolvedCutoff = now - Math.max(config.profileTimeoutMs, config.inviteTimeoutMs, config.leaderboardTimeoutMs) * 4;
      for (let index = pendingLeaderboards.length - 1; index >= 0; index -= 1) {
        if (Date.parse(pendingLeaderboards[index].requestedAt) < resolvedCutoff) pendingLeaderboards.splice(index, 1);
      }
      for (let index = pendingProfiles.length - 1; index >= 0; index -= 1) {
        if (pendingProfiles[index].resolved && Date.parse(pendingProfiles[index].requestedAt) < resolvedCutoff) {
          pendingProfiles.splice(index, 1);
        }
      }
      for (let index = pendingInvites.length - 1; index >= 0; index -= 1) {
        if (pendingInvites[index].resolved && Date.parse(pendingInvites[index].requestedAt) < resolvedCutoff) {
          pendingInvites.splice(index, 1);
        }
      }
      for (const [key, recent] of recentProfiles) {
        if (recent.at < now - config.duplicateWindowMs * 4) recentProfiles.delete(key);
      }
    }

    function findRow(name) {
      if (!leaderboard) return null;
      const normalized = core.normalizeName(name);
      return leaderboard.rows.find((row) => core.normalizeName(row.name) === normalized) || null;
    }

    function leaderboardContext(name) {
      const row = findRow(name);
      if (!leaderboard || !row) return { source: "unknown", leaderboard: null };
      return {
        source: "leaderboard",
        leaderboard: {
          typeHrid: leaderboard.typeHrid,
          categoryHrid: leaderboard.categoryHrid,
          filters: core.structuredCloneSafe(leaderboard.filters),
          rank: row.rank,
          value1: row.value1 ?? null,
          value2: row.value2 ?? null,
          revision: leaderboard.revision,
          capturedAt: leaderboard.capturedAt
        }
      };
    }

    function pendingByName(list, name) {
      const normalized = core.normalizeName(name);
      return list.filter((entry) => entry.normalizedName === normalized && !entry.resolved);
    }

    function resolveInvite(entry, event, outcome, correlation, errorKey) {
      entry.resolved = true;
      entry.record = core.applyInviteOutcome(entry.record, outcome, event.at, correlation, errorKey);
      return { type: "update_invite", invite: entry.record };
    }

    function filterKey(filters) {
      return [filters?.guildType || "all", filters?.gameMode || "all", filters?.trial || "all"].join("|");
    }

    function matchesLeaderboard(request, snapshot) {
      if (request.resolved) return false;
      const same = (left, right) => !left || !right || left === right;
      return same(request.leaderboard.typeHrid, snapshot.typeHrid) &&
        same(request.leaderboard.categoryHrid, snapshot.categoryHrid) &&
        (snapshot.filtersKnown === false || filterKey(request.leaderboard.filters) === filterKey(snapshot.filters));
    }

    function makeLeaderboardRecord(request, snapshot) {
      const captureId = core.uuid(randomUUID);
      const resolvedFilters = snapshot.filtersKnown === false ? request.leaderboard.filters : snapshot.filters;
      const key = filterKey(resolvedFilters);
      const capture = {
        id: captureId,
        typeHrid: snapshot.typeHrid || request.leaderboard.typeHrid || null,
        categoryHrid: snapshot.categoryHrid || request.leaderboard.categoryHrid || null,
        filters: core.structuredCloneSafe(resolvedFilters),
        filterKey: key,
        columnNames: Array.isArray(snapshot.columnNames) ? [...snapshot.columnNames] : [],
        requestedAt: request.requestedAt,
        capturedAt: snapshot.capturedAt,
        revision: snapshot.revision,
        rowCount: snapshot.rows.length
      };
      const entries = [];
      const players = [];
      for (let index = 0; index < snapshot.rows.length; index += 1) {
        const row = snapshot.rows[index];
        const player = core.playerFromLeaderboard({
          name: row.name,
          characterId: row.characterId,
          typeHrid: capture.typeHrid,
          categoryHrid: capture.categoryHrid
        }, snapshot.capturedAt);
        if (!player.normalizedName) continue;
        const value1 = core.nullableNumber(row.value1);
        const value2 = core.nullableNumber(row.value2);
        entries.push({
          id: `${captureId}:${index + 1}`,
          captureId,
          playerKey: player.playerKey,
          characterId: player.characterId,
          normalizedName: player.normalizedName,
          name: player.currentName,
          typeHrid: capture.typeHrid,
          categoryHrid: capture.categoryHrid,
          filters: { ...capture.filters },
          filterKey: key,
          columnNames: [...capture.columnNames],
          rank: core.nullableNumber(row.rank),
          value1,
          value2,
          experienceValue: value2 ?? value1,
          capturedAt: snapshot.capturedAt
        });
        players.push(player);
      }
      return {
        type: "record_leaderboard",
        capture,
        entries,
        players
      };
    }

    function consume(event) {
      if (!event) return [];
      prune(Date.parse(event.at || 0) || Date.now());
      if (event.kind === "identity") {
        if (identity && (identity.characterId !== event.identity.characterId || identity.hostname !== event.identity.hostname)) {
          pendingProfiles.length = 0;
          pendingInvites.length = 0;
        }
        profileTarget = null;
        identity = event.identity;
        const actions = [{ type: "identity", identity }];
        const joined = (event.guildCharacters || []).filter(
          (character) => character?.status === "joined" && character.name
        );
        if (joined.length) {
          actions.push({
            type: "sync_guild_members",
            characters: joined,
            observedAt: event.at,
            identity
          });
        }
        if (event.chatPlayers?.length) actions.push({ type: "discover_players", players: event.chatPlayers, observedAt: event.at });
        return actions;
      }
      if (event.kind === "chat_players") {
        return [{ type: "discover_players", players: event.players, observedAt: event.at }];
      }
      if (event.kind === "leaderboard_snapshot") {
        leaderboard = event.leaderboard;
        const actions = [{ type: "leaderboard", leaderboard, pending: false }];
        if (!core.isPlayerLeaderboard(leaderboard)) {
          actions.push({ type: "record_guild_leaderboard", leaderboard });
        }
        const request = [...pendingLeaderboards].reverse().find((entry) => matchesLeaderboard(entry, leaderboard));
        if (request) {
          request.resolved = true;
          if (core.isPlayerLeaderboard(leaderboard)) actions.push(makeLeaderboardRecord(request, leaderboard));
        }
        return actions;
      }
      if (event.kind === "leaderboard_requested") {
        const requestedLeaderboard = core.structuredCloneSafe(event.leaderboard);
        pendingLeaderboards.push({
          id: core.uuid(randomUUID),
          requestedAt: event.at,
          leaderboard: requestedLeaderboard,
          resolved: false
        });
        return [{ type: "leaderboard", leaderboard: requestedLeaderboard, pending: true }];
      }
      if (event.kind === "profile_target_selected") {
        profileTarget = { name: core.normalizeName(event.name), source: event.source, at: event.at };
        return [];
      }
      if (event.kind === "profile_requested") {
        const age = Date.parse(event.at) - Date.parse(profileTarget?.at);
        const fromChat = profileTarget?.source === "chat" &&
          profileTarget.name === core.normalizeName(event.name) && age >= 0 && age <= config.profileTimeoutMs;
        profileTarget = null;
        pendingProfiles.push({
          name: event.name,
          normalizedName: core.normalizeName(event.name),
          requestedAt: event.at,
          context: fromChat ? { source: "chat", leaderboard: null } : leaderboardContext(event.name),
          resolved: false
        });
        return [];
      }
      if (event.kind === "profile_received") {
        const normalized = core.normalizeName(event.profile.name);
        const candidates = pendingByName(pendingProfiles, event.profile.name);
        const pending = candidates[candidates.length - 1];
        if (pending) pending.resolved = true;
        const context = pending ? pending.context : { source: "unknown", leaderboard: null };
        const profile = event.profile;
        const metrics = profile.progressSnapshot?.metrics;
        const duplicateKey = [
          normalized,
          profile.characterId ?? "",
          profile.gameMode ?? "",
          profile.guildId ?? "",
          profile.guildName ?? "",
          profile.guildRole ?? "",
          profile.activityState ?? "",
          profile.presenceSnapshot?.state ?? "",
          profile.presenceSnapshot?.actionType ?? "",
          metrics?.totalLevel ?? "",
          metrics?.totalExperience ?? "",
          metrics?.combatLevel ?? "",
          metrics?.achievementsCompleted ?? "",
          leaderboard?.revision || 0
        ].join("|");
        const last = recentProfiles.get(duplicateKey);
        const time = Date.parse(event.at);
        if (last && time - last.at < config.duplicateWindowMs && (!pending || last.source === context.source)) return [];
        recentProfiles.set(duplicateKey, { at: time, source: context.source });
        const observation = core.makeObservation(event.profile, context, event.at, randomUUID);
        if (pending) observation.requestedView = true;
        return [{ type: "record_observation", player: core.playerFromProfile(event.profile, event.at), observation }];
      }
      if (event.kind === "invite_attempted") {
        const player = core.playerFromInvite(event.name, event.at);
        const record = core.makeInviteEvent(event.name, event.at, identity, null, randomUUID);
        pendingInvites.push({
          normalizedName: record.normalizedName,
          requestedAt: event.at,
          resolved: false,
          record
        });
        return [{ type: "record_invite", player, invite: record }];
      }
      if (event.kind === "request_failed" && event.errorKey === "errorNotification.characterNameNotFound") {
        const matches = (entry) => {
          const age = Date.parse(event.at) - Date.parse(entry.requestedAt);
          return !entry.resolved && age >= 0 && age < config.profileTimeoutMs &&
            (!event.name || entry.normalizedName === core.normalizeName(event.name));
        };
        const profiles = pendingProfiles.filter(matches);
        const invites = pendingInvites.filter(matches);
        const names = new Set(profiles.map((entry) => entry.normalizedName));
        // The server may omit the target name. Never guess between concurrent
        // profile requests or between a profile lookup and an invitation.
        if (names.size === 1 && invites.length === 0) {
          for (const entry of profiles) entry.resolved = true;
          const player = core.playerFromLeaderboard({ name: profiles[0].name }, event.at);
          return [{ type: "record_profile_not_found", player: {
            ...player, lastLeaderboardSeenAt: null, profileNotFoundAt: event.at
          } }];
        }
        if (profiles.length) return [];
      }
      if (event.kind === "invite_succeeded" || event.kind === "request_failed") {
        const candidates = event.name
          ? pendingByName(pendingInvites, event.name)
          : pendingInvites.filter((entry) => !entry.resolved);
        if (candidates.length === 1) {
          const outcome = event.kind === "invite_succeeded" ? "sent" : event.outcome;
          const correlation = event.kind === "invite_succeeded" ? event.correlation : "error";
          return [resolveInvite(candidates[0], event, outcome, correlation, event.errorKey)];
        }
        if (candidates.length > 1) {
          return candidates.map((entry) => resolveInvite(entry, event, "ambiguous", "ambiguous", event.errorKey));
        }
        return [];
      }
      if (event.kind === "guild_characters") {
        const actions = [];
        if (identity) {
          identity = { ...identity, guildId: event.guildId ?? identity.guildId, guildName: event.guildName ?? identity.guildName };
          actions.push({ type: "identity", identity });
        }
        const joined = event.characters.filter(
          (character) => character?.status === "joined" && character.name
        );
        if (joined.length) {
          actions.push({
            type: "sync_guild_members",
            characters: joined,
            observedAt: event.at,
            identity
          });
        }
        for (const character of event.characters) {
          if (character.status !== "invited" || !character.name) continue;
          const candidates = pendingByName(pendingInvites, character.name);
          if (candidates.length === 1) {
            actions.push(resolveInvite(candidates[0], event, "sent", "guild_characters_updated", null));
          } else if (candidates.length === 0) {
            actions.push({
              type: "detected_invite",
              character,
              detectedAt: event.at,
              identity
            });
          }
        }
        return actions;
      }
      return [];
    }

    function hasPending() {
      return pendingProfiles.some((entry) => !entry.resolved) || pendingInvites.some((entry) => !entry.resolved);
    }

    function expire(now = Date.now()) {
      if (!pendingProfiles.length && !pendingInvites.length && !pendingLeaderboards.length && !recentProfiles.size) return [];
      prune(now);
      const actions = [];
      for (const entry of pendingProfiles) {
        if (!entry.resolved && now - Date.parse(entry.requestedAt) >= config.profileTimeoutMs) {
          entry.resolved = true;
          actions.push({ type: "profile_timeout", name: entry.name, requestedAt: entry.requestedAt });
        }
      }
      for (const entry of pendingInvites) {
        if (!entry.resolved && now - Date.parse(entry.requestedAt) >= config.inviteTimeoutMs) {
          actions.push(resolveInvite(entry, { at: new Date(now).toISOString() }, "timeout", "timeout", null));
        }
      }
      return actions;
    }

    function state() {
      return {
        identity: core.structuredCloneSafe(identity),
        leaderboard: core.structuredCloneSafe(leaderboard),
        pendingProfiles: pendingProfiles.filter((entry) => !entry.resolved).length,
        pendingLeaderboards: pendingLeaderboards.filter((entry) => !entry.resolved).length,
        pendingInvites: pendingInvites.filter((entry) => !entry.resolved).length
      };
    }

    return { consume, expire, hasPending, state };
  }

  app.contextTracker = Object.freeze({ createContextTracker });
})(globalThis);

// ---- src/runtime/storage.js ----
(function initStorage(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const STORE_NAMES = ["players", "profileObservations", "inviteEvents", "leaderboardCaptures", "leaderboardEntries", "metadata"];

  const DATA_STORES = STORE_NAMES.filter((name) => name !== "metadata");

  // Site-wide directory lives separately from character recruitment data.
  // Reuse metadata so existing databases need no version upgrade or migration.
  function guildNamespace(hostname) {
    return `site:${String(hostname).toLowerCase()}|guild-directory:v1`;
  }

  function guildRecords(leaderboard) {
    if (!leaderboard || core.isPlayerLeaderboard(leaderboard) || !core.isIsoDate(leaderboard.capturedAt)) return [];
    const records = new Map();
    for (const row of leaderboard.rows || []) {
      const guildId = core.nullableNumber(row?.guildId);
      if (!Number.isSafeInteger(guildId) || guildId <= 0 || typeof row?.guildId === "boolean") continue;
      records.set(guildId, mergeGuild(records.get(guildId), {
        guildId,
        name: typeof row.name === "string" ? row.name.trim() : "",
        firstSeenAt: leaderboard.capturedAt,
        lastSeenAt: leaderboard.capturedAt
      }));
    }
    return [...records.values()];
  }

  function mergeGuild(existing, incoming) {
    if (!existing) return incoming;
    const newest = incoming.lastSeenAt >= existing.lastSeenAt;
    return {
      guildId: incoming.guildId,
      name: newest && incoming.name ? incoming.name : existing.name || incoming.name,
      firstSeenAt: incoming.firstSeenAt < existing.firstSeenAt ? incoming.firstSeenAt : existing.firstSeenAt,
      lastSeenAt: newest ? incoming.lastSeenAt : existing.lastSeenAt
    };
  }

  function namespaceFor(identity) {
    if (!identity || identity.characterId == null) return null;
    return `${String(identity.hostname || "unknown").toLowerCase()}|character:${Number(identity.characterId)}`;
  }

  function dbRecord(namespace, kind, record) {
    const id = kind === "players" ? record.playerKey : record.id;
    return { ...record, pk: `${namespace}::${id}`, namespace };
  }

  function publicRecord(record) {
    if (!record) return record;
    const clone = { ...record };
    delete clone.pk;
    delete clone.namespace;
    return clone;
  }

  function isEligibleLeaderboardEntry(player, entry) {
    const guildObservedAt = Date.parse(player?.latestGuild?.observedAt || 0);
    const capturedAt = Date.parse(entry?.capturedAt || 0);
    return player?.latestGuild?.state === "none" &&
      guildObservedAt > 0 && capturedAt > 0 && guildObservedAt <= capturedAt &&
      core.nullableNumber(entry?.experienceValue) !== null;
  }

  function requestPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
    });
  }

  function transactionPromise(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
      transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
    });
  }

  function openDatabase(indexedDBImpl = root.indexedDB) {
    if (!indexedDBImpl) return Promise.reject(new Error("IndexedDB is unavailable"));
    return new Promise((resolve, reject) => {
      const request = indexedDBImpl.open(app.config.databaseName, app.config.databaseVersion);
      request.onerror = () => reject(request.error || new Error("Unable to open IndexedDB"));
      request.onblocked = () => reject(new Error("IndexedDB upgrade is blocked by another tab"));
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("players")) {
          const players = db.createObjectStore("players", { keyPath: "pk" });
          players.createIndex("namespace", "namespace", { unique: false });
          players.createIndex("namespace_character", ["namespace", "characterId"], { unique: false });
          players.createIndex("namespace_name", ["namespace", "normalizedName"], { unique: false });
          players.createIndex("namespace_last_viewed", ["namespace", "lastViewedAt"], { unique: false });
        }
        if (!db.objectStoreNames.contains("profileObservations")) {
          const observations = db.createObjectStore("profileObservations", { keyPath: "pk" });
          observations.createIndex("namespace", "namespace", { unique: false });
          observations.createIndex("namespace_player", ["namespace", "playerKey"], { unique: false });
          observations.createIndex("namespace_viewed", ["namespace", "viewedAt"], { unique: false });
        }
        if (!db.objectStoreNames.contains("inviteEvents")) {
          const invites = db.createObjectStore("inviteEvents", { keyPath: "pk" });
          invites.createIndex("namespace", "namespace", { unique: false });
          invites.createIndex("namespace_player", ["namespace", "playerKey"], { unique: false });
          invites.createIndex("namespace_attempted", ["namespace", "attemptedAt"], { unique: false });
          invites.createIndex("namespace_outcome", ["namespace", "outcome"], { unique: false });
        }
        if (!db.objectStoreNames.contains("leaderboardCaptures")) {
          const captures = db.createObjectStore("leaderboardCaptures", { keyPath: "pk" });
          captures.createIndex("namespace", "namespace", { unique: false });
          captures.createIndex("namespace_captured", ["namespace", "capturedAt"], { unique: false });
          captures.createIndex("namespace_category", ["namespace", "categoryHrid"], { unique: false });
        }
        if (!db.objectStoreNames.contains("leaderboardEntries")) {
          const entries = db.createObjectStore("leaderboardEntries", { keyPath: "pk" });
          entries.createIndex("namespace", "namespace", { unique: false });
          entries.createIndex("namespace_player", ["namespace", "playerKey"], { unique: false });
          entries.createIndex("namespace_capture", ["namespace", "captureId"], { unique: false });
          entries.createIndex("namespace_captured", ["namespace", "capturedAt"], { unique: false });
        }
        if (!db.objectStoreNames.contains("metadata")) {
          const metadata = db.createObjectStore("metadata", { keyPath: "pk" });
          metadata.createIndex("namespace", "namespace", { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
    });
  }

  function createRepository(options = {}) {
    let databasePromise = null;
    // Retain only the last namespace. Shared view records are read-only to callers.
    let cachedView = null;
    const snapshotRevisions = new WeakMap();

    function markChanged(transaction, namespace, names) {
      const metadata = transaction.objectStore("metadata");
      for (const name of names) metadata.put({
        pk: `${namespace}::revision:${name}`, namespace,
        store: name, revision: core.uuid()
      });
    }
    const indexedDBImpl = options.indexedDB || root.indexedDB;

    function database() {
      if (!databasePromise) {
        databasePromise = openDatabase(indexedDBImpl).then((db) => {
          db.onversionchange = () => {
            db.close();
            databasePromise = null;
          };
          db.onclose = () => {
            databasePromise = null;
          };
          return db;
        }).catch((error) => {
          databasePromise = null;
          throw error;
        });
      }
      return databasePromise;
    }

    async function guildDirectory(hostname) {
      const db = await database();
      const tx = db.transaction(["metadata"], "readonly");
      const done = transactionPromise(tx);
      try {
        const records = await requestPromise(tx.objectStore("metadata").index("namespace").getAll(guildNamespace(hostname)));
        await done;
        return records.map(publicRecord).sort((a, b) => a.guildId - b.guildId);
      } catch (error) {
        await done.catch(() => {});
        throw error;
      }
    }

    async function recordGuildLeaderboard(hostname, leaderboard) {
      const incoming = guildRecords(leaderboard);
      if (!incoming.length) return;
      const db = await database();
      const tx = db.transaction(["metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        const store = tx.objectStore("metadata");
        const namespace = guildNamespace(hostname);
        const existingRecords = await requestPromise(store.index("namespace").getAll(namespace));
        const existingById = new Map(existingRecords.map((record) => [record.guildId, record]));
        for (const record of incoming) {
          const pk = `${namespace}::guild:${record.guildId}`;
          const existing = existingById.get(record.guildId);
          store.put({ ...mergeGuild(existing, record), pk, namespace });
        }
        await done;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function rewritePlayerKey(transaction, namespace, oldKey, newKey) {
      if (!oldKey || oldKey === newKey) return;
      for (const storeName of ["profileObservations", "inviteEvents", "leaderboardEntries"]) {
        const store = transaction.objectStore(storeName);
        const records = await requestPromise(store.index("namespace_player").getAll([namespace, oldKey]));
        for (const record of records) {
          record.playerKey = newKey;
          store.put(record);
        }
        if (records.length) markChanged(transaction, namespace, [storeName]);
      }
    }

    async function findPlayer(transaction, namespace, player) {
      const store = transaction.objectStore("players");
      const candidates = new Map();
      if (player.characterId != null) {
        const records = await requestPromise(store.index("namespace_character").getAll([namespace, Number(player.characterId)]));
        for (const record of records) candidates.set(record.playerKey, publicRecord(record));
      }
      if (player.normalizedName) {
        const records = await requestPromise(store.index("namespace_name").getAll([namespace, player.normalizedName]));
        for (const record of records) candidates.set(record.playerKey, publicRecord(record));
      }
      if (!candidates.size) return null;
      const resolved = app.dataQuality.mergeIdentity([...candidates.values()], player);
      for (const key of resolved.oldKeys) {
        await rewritePlayerKey(transaction, namespace, key, resolved.player.playerKey);
        store.delete(`${namespace}::${key}`);
      }
      return resolved.player;
    }

    async function writeObservation(tx, namespace, player, observation) {
      const existing = await findPlayer(tx, namespace, player);
      const merged = core.mergePlayer(existing, player);
      if (existing && existing.playerKey !== merged.playerKey) {
        await rewritePlayerKey(tx, namespace, existing.playerKey, merged.playerKey);
        tx.objectStore("players").delete(`${namespace}::${existing.playerKey}`);
      }
      observation.playerKey = merged.playerKey;
      const observationStore = tx.objectStore("profileObservations");
      const existingObservations = await requestPromise(observationStore.index("namespace_player").getAll([namespace, merged.playerKey]));
      const sameTime = existingObservations.filter((event) => event.viewedAt === observation.viewedAt);
      if (sameTime.length) {
        const key = app.dataQuality.signature(observation);
        const duplicate = sameTime.find((event) => app.dataQuality.signature(event) === key);
        if (duplicate) observation.id = duplicate.id;
      }
      tx.objectStore("players").put(dbRecord(namespace, "players", merged));
      observationStore.put(dbRecord(namespace, "profileObservations", observation));
      return { player: merged, observation };
    }

    async function recordObservation(namespace, player, observation) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        const result = await writeObservation(tx, namespace, player, observation);
        markChanged(tx, namespace, ["players", "profileObservations"]);
        await done;
        return result;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function recordObservations(namespace, items) {
      if (!items?.length) return [];
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      const results = [];
      try {
        for (const item of items) {
          results.push(await writeObservation(tx, namespace, item.player, item.observation));
        }
        markChanged(tx, namespace, ["players", "profileObservations"]);
        await done;
        return results;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function recordLeaderboard(namespace, players, capture, entries) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardCaptures", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      const mergedPlayers = [];
      const eligibleEntries = [];
      try {
        for (let index = 0; index < (players || []).length; index += 1) {
          const player = players[index];
          if (!player?.normalizedName) continue;
          const existing = await findPlayer(tx, namespace, player);
          const merged = core.mergePlayer(existing, player);
          if (existing && existing.playerKey !== merged.playerKey) {
            await rewritePlayerKey(tx, namespace, existing.playerKey, merged.playerKey);
            tx.objectStore("players").delete(`${namespace}::${existing.playerKey}`);
          }
          if (entries[index]) {
            entries[index].playerKey = merged.playerKey;
            if (isEligibleLeaderboardEntry(merged, entries[index])) {
              eligibleEntries.push({
                ...entries[index],
                noGuildConfirmedAtCapture: true
              });
            }
          }
          tx.objectStore("players").put(dbRecord(namespace, "players", merged));
          mergedPlayers.push(merged);
        }
        const storedCapture = { ...capture, eligibleRowCount: eligibleEntries.length };
        tx.objectStore("leaderboardCaptures").put(dbRecord(namespace, "leaderboardCaptures", storedCapture));
        for (const entry of eligibleEntries) {
          tx.objectStore("leaderboardEntries").put(dbRecord(namespace, "leaderboardEntries", entry));
        }
        markChanged(tx, namespace, ["leaderboardCaptures",
          ...(mergedPlayers.length ? ["players"] : []),
          ...(eligibleEntries.length ? ["leaderboardEntries"] : [])]);
        await done;
        return { players: mergedPlayers, capture: storedCapture, entries: eligibleEntries };
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function recordInvite(namespace, player, invite) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        const existing = await findPlayer(tx, namespace, player);
        const merged = core.mergePlayer(existing, player);
        invite.playerKey = merged.playerKey;
        const inviteStore = tx.objectStore("inviteEvents");
        const existingInvites = await requestPromise(inviteStore.index("namespace_player").getAll([namespace, merged.playerKey]));
        const key = app.dataQuality.inviteSignature(invite);
        const duplicate = existingInvites.find((event) => app.dataQuality.inviteSignature(event) === key);
        if (duplicate) {
          const result = app.dataQuality.mergeInvite(publicRecord(duplicate), invite);
          if (!result.conflict) Object.assign(invite, result.record);
        }
        merged.lastInvitedAt = core.laterIso
          ? core.laterIso(merged.lastInvitedAt, invite.attemptedAt)
          : invite.attemptedAt;
        tx.objectStore("players").put(dbRecord(namespace, "players", merged));
        inviteStore.put(dbRecord(namespace, "inviteEvents", invite));
        markChanged(tx, namespace, ["players", "inviteEvents"]);
        await done;
        return { player: merged, invite };
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function upsertPlayers(namespace, players) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      const mergedPlayers = [];
      try {
        for (const player of players || []) {
          if (!player?.normalizedName) continue;
          const existing = await findPlayer(tx, namespace, player);
          const merged = core.mergePlayer(existing, player);
          if (existing && existing.playerKey !== merged.playerKey) {
            await rewritePlayerKey(tx, namespace, existing.playerKey, merged.playerKey);
            tx.objectStore("players").delete(`${namespace}::${existing.playerKey}`);
          }
          tx.objectStore("players").put(dbRecord(namespace, "players", merged));
          mergedPlayers.push(merged);
        }
        if (mergedPlayers.length) markChanged(tx, namespace, ["players"]);
        await done;
        return mergedPlayers;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function updateInvite(namespace, invite) {
      const db = await database();
      const tx = db.transaction(["inviteEvents", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        const store = tx.objectStore("inviteEvents");
        let existing = await requestPromise(store.get(`${namespace}::${invite.id}`));
        if (!existing) {
          const records = await requestPromise(store.index("namespace").getAll(namespace));
          existing = records.find((record) => {
            if (invite.playerKey !== record.playerKey && !invite.playerKey.startsWith("name:")) return false;
            return app.dataQuality.inviteSignature(record) === app.dataQuality.inviteSignature({ ...invite, playerKey: record.playerKey });
          });
        }
        const incoming = {
          ...invite,
          playerKey: existing?.playerKey || invite.playerKey
        };
        const next = existing ? app.dataQuality.mergeInvite(publicRecord(existing), incoming).record : incoming;
        store.put(dbRecord(namespace, "inviteEvents", next));
        markChanged(tx, namespace, ["inviteEvents"]);
        await done;
        return next;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function snapshot(namespace, options = {}) {
      const db = await database();
      const tx = db.transaction(STORE_NAMES, "readonly");
      const done = transactionPromise(tx);
      try {
        // Read revisions and rows in one transaction, including other tabs' commits.
        const metadata = await requestPromise(tx.objectStore("metadata").index("namespace").getAll(namespace));
        const revisions = new Map(metadata.filter((record) => record.store && record.revision)
          .map((record) => [record.store, record.revision]));
        // Older running versions do not write revisions. Bound reuse between
        // full reads; opening/manual refresh always bypasses this cache too.
        const previous = options.reuse && !options.force && cachedView?.namespace === namespace &&
          Date.now() - cachedView.fullReadAt < 60_000 ? cachedView : null;
        const data = Object.fromEntries(DATA_STORES.map((name) => [name, null]));
        await Promise.all(DATA_STORES.map(async (name) => {
          if (previous && previous.revisions.get(name) === revisions.get(name)) {
            data[name] = previous.data[name];
          } else {
            const records = await requestPromise(tx.objectStore(name).index("namespace").getAll(namespace));
            data[name] = records.map(publicRecord);
          }
        }));
        await done;
        const result = previous && DATA_STORES.every((name) => data[name] === previous.data[name]) ? previous.data : data;
        snapshotRevisions.set(result, { namespace, revisions });
        if (options.reuse) cachedView = { namespace, revisions, data: result, fullReadAt: previous?.fullReadAt ?? Date.now() };
        return result;
      } catch (error) {
        await done.catch(() => {});
        throw error;
      }
    }

    async function clearStoreNamespace(store, namespace) {
      const keys = await requestPromise(store.index("namespace").getAllKeys(namespace));
      for (const key of keys) store.delete(key);
    }

    async function replaceSnapshot(namespace, data, expected = null) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardCaptures", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        if (expected) {
          const expectedMeta = snapshotRevisions.get(expected);
          let currentRevisions = null;
          if (expectedMeta?.namespace === namespace) {
            const metadata = await requestPromise(tx.objectStore("metadata").index("namespace").getAll(namespace));
            currentRevisions = new Map(metadata.filter((record) => record.store && record.revision)
              .map((record) => [record.store, record.revision]));
          }
          for (const name of app.dataQuality.stores) {
            if (currentRevisions) {
              const expectedRev = expectedMeta.revisions.get(name);
              const currentRev = currentRevisions.get(name);
              if (expectedRev !== currentRev) throw new Error("maintenance_changed");
              if (expectedRev !== undefined) continue;
            }
            const expectedRows = expected[name] || [];
            const index = tx.objectStore(name).index("namespace");
            if (typeof index.count === "function") {
              const count = await requestPromise(index.count(namespace));
              if (count !== expectedRows.length) throw new Error("maintenance_changed");
              if (count === 0) continue;
            }
            const records = await requestPromise(index.getAll(namespace));
            if (JSON.stringify(records.map(publicRecord)) !== JSON.stringify(expectedRows)) throw new Error("maintenance_changed");
          }
        }
        for (const name of ["players", "profileObservations", "inviteEvents", "leaderboardCaptures", "leaderboardEntries"]) {
          await clearStoreNamespace(tx.objectStore(name), namespace);
          for (const record of data[name] || []) {
            tx.objectStore(name).put(dbRecord(namespace, name, record));
          }
        }
        markChanged(tx, namespace, DATA_STORES);
        await done;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function deletePlayer(namespace, key) {
      const db = await database();
      const tx = db.transaction(["players", "profileObservations", "inviteEvents", "leaderboardEntries", "metadata"], "readwrite");
      const done = transactionPromise(tx);
      try {
        tx.objectStore("players").delete(`${namespace}::${key}`);
        for (const name of ["profileObservations", "inviteEvents", "leaderboardEntries"]) {
          const store = tx.objectStore(name);
          const keys = await requestPromise(store.index("namespace_player").getAllKeys([namespace, key]));
          for (const recordKey of keys) store.delete(recordKey);
        }
        markChanged(tx, namespace, ["players", "profileObservations", "inviteEvents", "leaderboardEntries"]);
        await done;
      } catch (error) {
        tx.abort();
        await done.catch(() => {});
        throw error;
      }
    }

    async function clearNamespace(namespace) {
      return replaceSnapshot(namespace, { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] });
    }

    async function close() {
      cachedView = null;
      if (!databasePromise) return;
      const pending = databasePromise;
      databasePromise = null;
      const db = await pending.catch(() => null);
      if (db) db.close();
    }

    return {
      namespaceFor,
      guildDirectory,
      recordGuildLeaderboard,
      recordObservation,
      recordObservations,
      recordLeaderboard,
      recordInvite,
      upsertPlayers,
      updateInvite,
      snapshot,
      replaceSnapshot,
      deletePlayer,
      clearNamespace,
      close
    };
  }

  function createMemoryRepository() {
    const spaces = new Map();
    const guilds = new Map();
    async function guildDirectory(hostname) {
      return core.structuredCloneSafe([...(guilds.get(guildNamespace(hostname)) || new Map()).values()]
        .sort((a, b) => a.guildId - b.guildId));
    }
    async function recordGuildLeaderboard(hostname, leaderboard) {
      const key = guildNamespace(hostname);
      if (!guilds.has(key)) guilds.set(key, new Map());
      const records = guilds.get(key);
      for (const record of guildRecords(leaderboard)) records.set(record.guildId, mergeGuild(records.get(record.guildId), record));
    }
    function get(namespace) {
      if (!spaces.has(namespace)) {
        spaces.set(namespace, { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] });
      }
      return spaces.get(namespace);
    }
    async function snapshot(namespace) {
      return core.structuredCloneSafe(get(namespace));
    }
    async function replaceSnapshot(namespace, data, expected = null) {
      if (expected && JSON.stringify(get(namespace)) !== JSON.stringify(expected)) throw new Error("maintenance_changed");
      spaces.set(namespace, core.structuredCloneSafe({
        players: data.players || [],
        profileObservations: data.profileObservations || [],
        inviteEvents: data.inviteEvents || [],
        leaderboardCaptures: data.leaderboardCaptures || [],
        leaderboardEntries: data.leaderboardEntries || []
      }));
    }
    function savePlayer(data, incoming) {
      const resolved = app.dataQuality.mergeIdentity(data.players, incoming);
      const oldKeys = new Set(resolved.oldKeys);
      for (const name of ["profileObservations", "inviteEvents", "leaderboardEntries"]) {
        for (const event of data[name]) if (oldKeys.has(event.playerKey)) event.playerKey = resolved.player.playerKey;
      }
      data.players = data.players.filter((player) => !oldKeys.has(player.playerKey));
      const index = data.players.findIndex((player) => player.playerKey === resolved.player.playerKey);
      if (index >= 0) data.players[index] = resolved.player;
      else data.players.push(resolved.player);
      return resolved.player;
    }
    async function recordObservation(namespace, player, observation) {
      const data = get(namespace);
      const merged = savePlayer(data, player);
      observation.playerKey = merged.playerKey;
      const sameTime = data.profileObservations.filter((event) => event.playerKey === merged.playerKey && event.viewedAt === observation.viewedAt);
      const duplicate = sameTime.length
        ? (() => {
          const key = app.dataQuality.signature(observation);
          return sameTime.find((event) => app.dataQuality.signature(event) === key);
        })()
        : null;
      if (duplicate) observation.id = duplicate.id;
      else data.profileObservations.push(core.structuredCloneSafe(observation));
      return { player: merged, observation };
    }
    async function recordObservations(namespace, items) {
      const results = [];
      for (const item of items || []) results.push(await recordObservation(namespace, item.player, item.observation));
      return results;
    }
    async function recordLeaderboard(namespace, players, capture, entries) {
      const data = get(namespace);
      const mergedPlayers = [];
      const eligibleEntries = [];
      for (let offset = 0; offset < (players || []).length; offset += 1) {
        const player = players[offset];
        const merged = savePlayer(data, player);
        if (entries[offset]) {
          entries[offset].playerKey = merged.playerKey;
          if (isEligibleLeaderboardEntry(merged, entries[offset])) {
            eligibleEntries.push({
              ...entries[offset],
              noGuildConfirmedAtCapture: true
            });
          }
        }
        mergedPlayers.push(core.structuredCloneSafe(merged));
      }
      const storedCapture = { ...capture, eligibleRowCount: eligibleEntries.length };
      data.leaderboardCaptures.push(core.structuredCloneSafe(storedCapture));
      data.leaderboardEntries.push(...core.structuredCloneSafe(eligibleEntries));
      return { players: mergedPlayers, capture: storedCapture, entries: eligibleEntries };
    }
    async function recordInvite(namespace, player, invite) {
      const data = get(namespace);
      const merged = savePlayer(data, player);
      invite.playerKey = merged.playerKey;
      merged.lastInvitedAt = core.laterIso(merged.lastInvitedAt, invite.attemptedAt);
      const key = app.dataQuality.inviteSignature(invite);
      const duplicate = data.inviteEvents.findIndex((event) => app.dataQuality.inviteSignature(event) === key);
      const result = duplicate >= 0 ? app.dataQuality.mergeInvite(data.inviteEvents[duplicate], invite) : null;
      if (result && !result.conflict) {
        Object.assign(invite, result.record);
        data.inviteEvents[duplicate] = core.structuredCloneSafe(invite);
      } else data.inviteEvents.push(core.structuredCloneSafe(invite));
      return { player: merged, invite };
    }
    async function upsertPlayers(namespace, players) {
      const data = get(namespace);
      const mergedPlayers = [];
      for (const player of players || []) {
        if (!player?.normalizedName) continue;
        const merged = savePlayer(data, player);
        mergedPlayers.push(core.structuredCloneSafe(merged));
      }
      return mergedPlayers;
    }
    async function updateInvite(namespace, invite) {
      const data = get(namespace);
      const index = data.inviteEvents.findIndex((event) => event.id === invite.id || (
        (event.playerKey === invite.playerKey || invite.playerKey.startsWith("name:")) &&
        app.dataQuality.inviteSignature(event) === app.dataQuality.inviteSignature({ ...invite, playerKey: event.playerKey })
      ));
      const next = index >= 0 ? app.dataQuality.mergeInvite(data.inviteEvents[index], { ...invite, playerKey: data.inviteEvents[index].playerKey }).record : invite;
      if (index >= 0) data.inviteEvents[index] = core.structuredCloneSafe(next);
      return next;
    }
    async function deletePlayer(namespace, key) {
      const data = get(namespace);
      data.players = data.players.filter((item) => item.playerKey !== key);
      data.profileObservations = data.profileObservations.filter((item) => item.playerKey !== key);
      data.inviteEvents = data.inviteEvents.filter((item) => item.playerKey !== key);
      data.leaderboardEntries = data.leaderboardEntries.filter((item) => item.playerKey !== key);
    }
    async function clearNamespace(namespace) {
      spaces.set(namespace, { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] });
    }
    return {
      namespaceFor,
      guildDirectory,
      recordGuildLeaderboard,
      snapshot,
      replaceSnapshot,
      recordObservation,
      recordObservations,
      recordLeaderboard,
      recordInvite,
      upsertPlayers,
      updateInvite,
      deletePlayer,
      clearNamespace,
      close: async () => {}
    };
  }

  app.storage = Object.freeze({
    STORE_NAMES,
    namespaceFor,
    openDatabase,
    createRepository,
    createMemoryRepository,
    publicRecord
  });
})(globalThis);

// ---- src/runtime/import-export.js ----
(function initImportExport(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;

  function cleanFilename(value) {
    return String(value || "character")
      .normalize("NFKC")
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
      .slice(0, 60) || "character";
  }

  function stableData(data, schemaVersion = app.config.schemaVersion) {
    const normalized = {
      players: [...(data.players || [])].sort((a, b) => a.playerKey.localeCompare(b.playerKey)),
      profileObservations: [...(data.profileObservations || [])].sort((a, b) => a.id.localeCompare(b.id)),
      inviteEvents: [...(data.inviteEvents || [])].sort((a, b) => a.id.localeCompare(b.id)),
      leaderboardCaptures: [...(data.leaderboardCaptures || [])].sort((a, b) => a.id.localeCompare(b.id)),
      leaderboardEntries: [...(data.leaderboardEntries || [])].sort((a, b) => a.id.localeCompare(b.id))
    };
    if (schemaVersion === 1) {
      delete normalized.leaderboardCaptures;
      delete normalized.leaderboardEntries;
    }
    return normalized;
  }

  async function sha256(text) {
    const bytes = new TextEncoder().encode(text);
    if (root.crypto?.subtle) {
      const digest = await root.crypto.subtle.digest("SHA-256", bytes);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    return null;
  }

  async function createBackup(data, source, exportedAt = new Date().toISOString()) {
    const normalized = stableData(data);
    const checksumValue = await sha256(JSON.stringify(normalized));
    return {
      format: app.config.appId,
      schemaVersion: app.config.schemaVersion,
      pluginVersion: app.config.version,
      exportedAt,
      source: {
        hostname: String(source?.hostname || "unknown"),
        characterId: core.nullableNumber(source?.characterId),
        characterName: String(source?.characterName || "")
      },
      counts: {
        players: normalized.players.length,
        profileObservations: normalized.profileObservations.length,
        inviteEvents: normalized.inviteEvents.length,
        leaderboardCaptures: normalized.leaderboardCaptures.length,
        leaderboardEntries: normalized.leaderboardEntries.length
      },
      checksum: checksumValue ? { algorithm: "SHA-256", value: checksumValue } : null,
      data: normalized
    };
  }

  function serializeBackup(backup) {
    // Whitespace is not part of the data checksum. Keep the same portable schema.
    return `${JSON.stringify(backup)}\n`;
  }

  function createGuildDirectoryExport(guilds, hostname, exportedAt = new Date().toISOString()) {
    const records = [...guilds].sort((a, b) => a.guildId - b.guildId);
    return {
      format: "mwi-guild-directory",
      schemaVersion: 1,
      hostname,
      exportedAt,
      coverage: "observed_leaderboards",
      count: records.length,
      guildIds: records.map((record) => record.guildId),
      guilds: records
    };
  }

  function validatePlayer(player) {
    return Boolean(
      player &&
        typeof player.playerKey === "string" &&
        typeof player.currentName === "string" &&
        typeof player.normalizedName === "string" &&
        core.isIsoDate(player.firstSeenAt) &&
        core.isIsoDate(player.lastSeenAt) &&
        Array.isArray(player.nameAliases) &&
        (player.ironCowLeaderboardSeenAt == null || core.isIsoDate(player.ironCowLeaderboardSeenAt)) &&
        (player.ironCowChatSeenAt == null || core.isIsoDate(player.ironCowChatSeenAt)) &&
        (player.standardLeaderboardSeenAt == null || core.isIsoDate(player.standardLeaderboardSeenAt)) &&
        (player.profileNotFoundAt == null || core.isIsoDate(player.profileNotFoundAt)) &&
        (player.systemAnnouncementSeenAt == null || core.isIsoDate(player.systemAnnouncementSeenAt)) &&
        (!player.socialSnapshot || (core.isIsoDate(player.socialSnapshot.observedAt) &&
          Number.isSafeInteger(player.socialSnapshot.totalLevel) && player.socialSnapshot.totalLevel >= 0 &&
          ["在线", "隐藏", "离线"].includes(player.socialSnapshot.presence) &&
          typeof player.socialSnapshot.activity === "string" && typeof player.socialSnapshot.icon === "boolean" &&
          (player.socialSnapshot.offlineDays === null || (Number.isSafeInteger(player.socialSnapshot.offlineDays) &&
            player.socialSnapshot.offlineDays >= 0 && player.socialSnapshot.offlineDays <= 100000))))
    );
  }

  function validateObservation(event, keys) {
    return Boolean(
      event &&
        typeof event.id === "string" &&
        keys.has(event.playerKey) &&
        typeof event.characterName === "string" &&
        core.isIsoDate(event.viewedAt) &&
        event.guildSnapshot &&
        (event.guildSnapshot.state === "joined" || event.guildSnapshot.state === "none") &&
        (!event.activitySnapshot ||
          (core.ACTIVITY_STATES.has(event.activitySnapshot.state) &&
            core.isIsoDate(event.activitySnapshot.observedAt)))
    );
  }

  function validateInvite(event, keys) {
    return Boolean(
      event &&
        typeof event.id === "string" &&
        keys.has(event.playerKey) &&
        typeof event.requestedName === "string" &&
        (event.attemptedAt === null || core.isIsoDate(event.attemptedAt)) &&
        core.OUTCOMES.has(event.outcome)
    );
  }

  function validateCapture(event) {
    return Boolean(event && typeof event.id === "string" && core.isIsoDate(event.capturedAt) && Number.isInteger(event.rowCount));
  }

  function validateLeaderboardEntry(event, keys, captureIds) {
    const eligibilityValid = event?.noGuildConfirmedAtCapture === undefined || (
      event.noGuildConfirmedAtCapture === true && core.nullableNumber(event.experienceValue) !== null
    );
    return Boolean(
      event && typeof event.id === "string" && keys.has(event.playerKey) && captureIds.has(event.captureId) &&
      typeof event.name === "string" && core.isIsoDate(event.capturedAt) && eligibilityValid
    );
  }

  async function validateBackup(backup) {
    const errors = [];
    if (!backup || backup.format !== app.config.appId) errors.push("format");
    if (!Number.isInteger(backup?.schemaVersion)) errors.push("schemaVersion");
    else if (backup.schemaVersion > app.config.schemaVersion) errors.push("futureVersion");
    else if (backup.schemaVersion < 1) errors.push("unsupportedVersion");
    if (!core.isIsoDate(backup?.exportedAt)) errors.push("exportedAt");
    if (!backup?.source || typeof backup.source.hostname !== "string") errors.push("source");
    const data = backup?.data;
    if (!data || !Array.isArray(data.players) || !Array.isArray(data.profileObservations) || !Array.isArray(data.inviteEvents)) {
      errors.push("data");
      return { valid: false, errors };
    }
    if (backup.schemaVersion >= 2 && (!Array.isArray(data.leaderboardCaptures) || !Array.isArray(data.leaderboardEntries))) {
      errors.push("data");
      return { valid: false, errors };
    }
    if (
      !backup.counts ||
      backup.counts.players !== data.players.length ||
      backup.counts.profileObservations !== data.profileObservations.length ||
      backup.counts.inviteEvents !== data.inviteEvents.length ||
      (backup.schemaVersion >= 2 && backup.counts.leaderboardCaptures !== data.leaderboardCaptures.length) ||
      (backup.schemaVersion >= 2 && backup.counts.leaderboardEntries !== data.leaderboardEntries.length)
    ) {
      errors.push("counts");
    }
    const playerKeys = new Set();
    const ids = new Set();
    for (const player of data.players) {
      if (!validatePlayer(player) || playerKeys.has(player.playerKey)) errors.push("player");
      playerKeys.add(player.playerKey);
    }
    for (const event of data.profileObservations) {
      if (!validateObservation(event, playerKeys) || ids.has(`observation:${event.id}`)) errors.push("observation");
      ids.add(`observation:${event.id}`);
    }
    for (const event of data.inviteEvents) {
      if (!validateInvite(event, playerKeys) || ids.has(`invite:${event.id}`)) errors.push("invite");
      ids.add(`invite:${event.id}`);
    }
    const captureIds = new Set();
    for (const capture of data.leaderboardCaptures || []) {
      if (!validateCapture(capture) || captureIds.has(capture.id)) errors.push("leaderboardCapture");
      captureIds.add(capture.id);
    }
    for (const entry of data.leaderboardEntries || []) {
      if (!validateLeaderboardEntry(entry, playerKeys, captureIds) || ids.has(`leaderboard:${entry.id}`)) errors.push("leaderboardEntry");
      ids.add(`leaderboard:${entry.id}`);
    }
    if (backup.checksum?.algorithm === "SHA-256") {
      const actual = await sha256(JSON.stringify(stableData(data, backup.schemaVersion)));
      if (actual && actual !== backup.checksum.value) errors.push("checksum");
    }
    return { valid: errors.length === 0, errors: [...new Set(errors)] };
  }

  async function parseBackupText(text) {
    if (new TextEncoder().encode(text).byteLength > app.config.maxImportBytes) {
      throw new Error("backup_too_large");
    }
    let backup;
    try {
      backup = JSON.parse(text);
    } catch (_error) {
      throw new Error("invalid_json");
    }
    const validation = await validateBackup(backup);
    if (!validation.valid) throw new Error(`invalid_backup:${validation.errors.join(",")}`);
    if (backup.schemaVersion === app.config.schemaVersion) return backup;
    const data = stableData(backup.data);
    return {
      ...backup,
      schemaVersion: app.config.schemaVersion,
      pluginVersion: app.config.version,
      counts: {
        players: data.players.length,
        profileObservations: data.profileObservations.length,
        inviteEvents: data.inviteEvents.length,
        leaderboardCaptures: data.leaderboardCaptures.length,
        leaderboardEntries: data.leaderboardEntries.length
      },
      checksum: null,
      data
    };
  }

  function parseSocialText(text, observedAt = new Date().toISOString()) {
    if (!core.isIsoDate(observedAt)) throw new Error("invalid_social_date");
    if (new TextEncoder().encode(text).byteLength > app.config.maxImportBytes) throw new Error("backup_too_large");
    const players = new Map();
    for (const [index, line] of String(text).split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      const columns = line.trim().split(/[｜|]/).map((value) => value.trim());
      const [name, levelText, presence, activity] = columns;
      const level = /^总等级\s*(\d+)$/.exec(levelText || "");
      const duration = /^(?:(\d+)\s*年\s*)?(\d+)\s*天前$/.exec(activity || "");
      const icon = activity === "图标（无文字标签）" || activity === "图标(无文字标签)";
      if (columns.length !== 4 || !name || !level || !Number.isSafeInteger(Number(level[1])) ||
          !["在线", "隐藏", "离线"].includes(presence) || (!duration && !icon && activity !== "未显示")) {
        throw new Error(`invalid_social_line:${index + 1}`);
      }
      const offlineDays = duration ? Number(duration[1] || 0) * 365 + Number(duration[2]) : null;
      if (offlineDays !== null && (!Number.isSafeInteger(offlineDays) || offlineDays > 100000)) {
        throw new Error(`invalid_social_line:${index + 1}`);
      }
      const player = core.playerFromLeaderboard({ name }, observedAt);
      player.lastLeaderboardSeenAt = null;
      player.socialSnapshot = { observedAt, totalLevel: Number(level[1]), presence, activity, offlineDays, icon };
      if (players.has(player.playerKey)) throw new Error(`duplicate_social_name:${index + 1}`);
      players.set(player.playerKey, player);
    }
    if (!players.size) throw new Error("empty_social_data");
    return stableData({ players: [...players.values()] });
  }

  async function parseImportText(text, source, observedAt = new Date().toISOString()) {
    if (/^\s*[\[{]/.test(text)) return parseBackupText(text);
    const backup = await createBackup(parseSocialText(text, observedAt), source, observedAt);
    backup.importKind = "social";
    return backup;
  }

  function identityMatches(source, identity) {
    return (
      String(source?.hostname || "").toLowerCase() === String(identity?.hostname || "").toLowerCase() &&
      Number(source?.characterId) === Number(identity?.characterId)
    );
  }

  function previewImport(current, backup, identity) {
    const currentPlayerKeys = new Set(current.players.map((record) => record.playerKey));
    const currentObservationIds = new Set(current.profileObservations.map((record) => record.id));
    const currentInviteIds = new Set(current.inviteEvents.map((record) => record.id));
    const currentCaptureIds = new Set((current.leaderboardCaptures || []).map((record) => record.id));
    const currentEntryIds = new Set((current.leaderboardEntries || []).map((record) => record.id));
    const merged = mergeSnapshots(current, backup.data, "merge");
    return {
      importKind: backup.importKind,
      source: backup.source,
      exportedAt: backup.exportedAt,
      schemaVersion: backup.schemaVersion,
      crossIdentity: !identityMatches(backup.source, identity),
      quality: merged.report,
      counts: backup.counts,
      duplicates: {
        players: backup.data.players.filter((record) => currentPlayerKeys.has(record.playerKey)).length,
        profileObservations: backup.data.profileObservations.filter((record) => currentObservationIds.has(record.id)).length,
        inviteEvents: backup.data.inviteEvents.filter((record) => currentInviteIds.has(record.id)).length,
        leaderboardCaptures: backup.data.leaderboardCaptures.filter((record) => currentCaptureIds.has(record.id)).length,
        leaderboardEntries: backup.data.leaderboardEntries.filter((record) => currentEntryIds.has(record.id)).length
      }
    };
  }

  function mergeSnapshots(current, incoming, strategy = "merge") {
    if (strategy === "replace") {
      const data = core.structuredCloneSafe(stableData(incoming));
      return {
        data,
        report: {
          addedPlayers: data.players.length,
          mergedPlayers: 0,
          addedObservations: data.profileObservations.length,
          skippedObservations: 0,
          addedInvites: data.inviteEvents.length,
          addedLeaderboardCaptures: data.leaderboardCaptures.length,
          addedLeaderboardEntries: data.leaderboardEntries.length,
          skippedInvites: 0,
          replaced: true
        }
      };
    }
    const players = new Map();
    const byCharacterId = new Map();
    const byNormalizedName = new Map();
    function indexPlayer(record) {
      players.set(record.playerKey, record);
      const id = core.nullableNumber(record.characterId);
      if (id !== null) {
        if (!byCharacterId.has(id)) byCharacterId.set(id, new Set());
        byCharacterId.get(id).add(record.playerKey);
      }
      const name = record.normalizedName || core.normalizeName(record.currentName);
      if (name) {
        if (!byNormalizedName.has(name)) byNormalizedName.set(name, new Set());
        byNormalizedName.get(name).add(record.playerKey);
      }
    }
    function unindexPlayer(key) {
      const record = players.get(key);
      if (!record) return;
      players.delete(key);
      const id = core.nullableNumber(record.characterId);
      if (id !== null) byCharacterId.get(id)?.delete(key);
      const name = record.normalizedName || core.normalizeName(record.currentName);
      if (name) byNormalizedName.get(name)?.delete(key);
    }
    for (const record of current.players) indexPlayer(core.structuredCloneSafe(record));
    const knownNames = new Map();
    for (const list of [current.players, incoming.players]) {
      for (const player of list) {
        if (player.characterId == null) continue;
        if (!knownNames.has(player.normalizedName)) knownNames.set(player.normalizedName, new Set());
        knownNames.get(player.normalizedName).add(Number(player.characterId));
      }
    }
    const remap = new Map();
    const keyUpgrades = new Map();
    let addedPlayers = 0;
    let mergedPlayers = 0;
    for (const player of incoming.players) {
      const candidateKeys = new Set();
      const id = core.nullableNumber(player.characterId);
      if (id !== null) {
        for (const key of byCharacterId.get(id) || []) candidateKeys.add(key);
      }
      const name = player.normalizedName || core.normalizeName(player.currentName);
      if (name) {
        for (const key of byNormalizedName.get(name) || []) candidateKeys.add(key);
      }
      let candidates = [];
      for (const key of candidateKeys) {
        const record = players.get(key);
        if (record) candidates.push(record);
      }
      if (knownNames.get(player.normalizedName)?.size > 1) {
        candidates = candidates.filter((record) => player.characterId == null
          ? record.characterId == null
          : record.characterId != null);
      }
      const matches = app.dataQuality.identityMatches(candidates, player);
      if (!matches.length) {
        indexPlayer(core.structuredCloneSafe(player));
        remap.set(player.playerKey, player.playerKey);
        addedPlayers += 1;
      } else {
        let resolvedKey = matches[0].playerKey;
        if (strategy === "merge") {
          const resolved = app.dataQuality.mergeIdentity(candidates, player);
          resolvedKey = resolved.player.playerKey;
          for (const oldKey of resolved.oldKeys) {
            unindexPlayer(oldKey);
            keyUpgrades.set(oldKey, resolvedKey);
          }
          unindexPlayer(resolvedKey);
          indexPlayer(resolved.player);
        }
        remap.set(player.playerKey, resolvedKey);
        mergedPlayers += 1;
      }
    }
    const resolveKey = (key) => {
      const seen = new Set();
      let next = key;
      while (keyUpgrades.has(next) && !seen.has(next)) {
        seen.add(next);
        next = keyUpgrades.get(next);
      }
      return next;
    };
    let updatedInvites = 0;
    let eventConflicts = 0;
    const observationAliases = new Map();
    function mergeEvents(name) {
      const hasPlayerKey = name !== "leaderboardCaptures";
      const existing = new Map(
        (current[name] || []).map((record) => {
          const next = core.structuredCloneSafe(record);
          if (hasPlayerKey) next.playerKey = resolveKey(record.playerKey);
          return [record.id, next];
        })
      );
      let added = 0;
      let skipped = 0;
      const trackContentIds = strategy === "add" && (name === "profileObservations" || name === "inviteEvents");
      const signature = name === "inviteEvents" ? app.dataQuality.inviteSignature : app.dataQuality.signature;
      const contentIds = trackContentIds
        ? new Map([...existing.values()].map((record) => [signature(record), record.id]))
        : null;
      for (const record of incoming[name] || []) {
        const next = core.structuredCloneSafe(record);
        if (hasPlayerKey) next.playerKey = resolveKey(remap.get(record.playerKey) || record.playerKey);
        if (name === "inviteEvents" && observationAliases.has(next.linkedObservationId)) next.linkedObservationId = observationAliases.get(next.linkedObservationId);
        if (existing.has(record.id)) {
          const previous = existing.get(record.id);
          if (strategy === "merge" && name === "inviteEvents") {
            const result = app.dataQuality.mergeInvite(previous, next);
            if (result.conflict) eventConflicts += 1;
            else if (app.dataQuality.signature(previous) !== app.dataQuality.signature(result.record)) {
              existing.set(record.id, result.record);
              updatedInvites += 1;
            }
          } else if (app.dataQuality.signature(previous) !== app.dataQuality.signature(next)) eventConflicts += 1;
          skipped += 1;
          continue;
        }
        if (trackContentIds) {
          const nextSig = signature(next);
          if (contentIds.has(nextSig)) {
            const keptId = contentIds.get(nextSig);
            if (name === "profileObservations") observationAliases.set(next.id, keptId);
            else if (app.dataQuality.mergeInvite(existing.get(keptId), next).conflict) eventConflicts += 1;
            skipped += 1;
            continue;
          }
          contentIds.set(nextSig, next.id);
        }
        existing.set(next.id, next);
        added += 1;
      }
      return { values: [...existing.values()], added, skipped };
    }
    const observations = mergeEvents("profileObservations");
    const invites = mergeEvents("inviteEvents");
    const captures = mergeEvents("leaderboardCaptures");
    const leaderboardEntries = mergeEvents("leaderboardEntries");
    const combined = {
      players: [...players.values()],
      profileObservations: observations.values,
      inviteEvents: invites.values,
      leaderboardCaptures: captures.values,
      leaderboardEntries: leaderboardEntries.values
    };
    const compacted = strategy === "merge" ? app.dataQuality.compactSnapshot(combined, { clone: false }) : { data: combined, report: {} };
    return {
      data: compacted.data,
      report: {
        ...compacted.report,
        updatedInvites: updatedInvites + (compacted.report.updatedInvites || 0),
        eventConflicts: eventConflicts + (compacted.report.eventConflicts || 0),
        addedPlayers,
        mergedPlayers,
        addedObservations: observations.added,
        skippedObservations: observations.skipped,
        addedInvites: invites.added,
        skippedInvites: invites.skipped,
        addedLeaderboardCaptures: captures.added,
        skippedLeaderboardCaptures: captures.skipped,
        addedLeaderboardEntries: leaderboardEntries.added,
        skippedLeaderboardEntries: leaderboardEntries.skipped
      }
    };
  }

  function csvCell(value) {
    let text = value == null ? "" : String(value);
    if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function csv(rows) {
    return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
  }

  function createCsvExports(data) {
    const players = [
      ["playerKey", "characterId", "currentName", "aliases", "guildState", "guildName", "guildRole", "guildObservedAt", "lastViewedAt", "lastInvitedAt"],
      ...data.players.map((player) => [
        player.playerKey,
        player.characterId,
        player.currentName,
        (player.nameAliases || []).join(" | "),
        player.latestGuild?.state,
        player.latestGuild?.guildName,
        player.latestGuild?.guildRole,
        player.latestGuild?.observedAt,
        player.lastViewedAt,
        player.lastInvitedAt
      ])
    ];
    const observations = [
      ["id", "playerKey", "characterName", "viewedAt", "source", "leaderboardType", "leaderboardCategory", "rank", "value1", "value2", "guildState", "guildName", "guildRole", "activityState", "actionType", "presenceState"],
      ...data.profileObservations.map((event) => [
        event.id,
        event.playerKey,
        event.characterName,
        event.viewedAt,
        event.source,
        event.leaderboard?.typeHrid,
        event.leaderboard?.categoryHrid,
        event.leaderboard?.rank,
        event.leaderboard?.value1,
        event.leaderboard?.value2,
        event.guildSnapshot?.state,
        event.guildSnapshot?.guildName,
        event.guildSnapshot?.guildRole,
        core.activityStateForObservation(event),
        event.presenceSnapshot?.actionType,
        event.presenceSnapshot?.state
      ])
    ];
    const invites = [
      ["id", "playerKey", "requestedName", "attemptedAt", "confirmedAt", "detectedAt", "outcome", "errorKey", "correlation", "hostname", "recruiterCharacterId", "guildName"],
      ...data.inviteEvents.map((event) => [
        event.id,
        event.playerKey,
        event.requestedName,
        event.attemptedAt,
        event.confirmedAt,
        event.detectedAt,
        event.outcome,
        event.errorKey,
        event.correlation,
        event.recruiter?.hostname,
        event.recruiter?.characterId,
        event.recruiter?.guildName
      ])
    ];
    const leaderboardCaptures = [
      ["id", "typeHrid", "categoryHrid", "filterKey", "requestedAt", "capturedAt", "revision", "rowCount", "eligibleRowCount", "columnNames"],
      ...(data.leaderboardCaptures || []).map((event) => [
        event.id, event.typeHrid, event.categoryHrid, event.filterKey, event.requestedAt, event.capturedAt,
        event.revision, event.rowCount, event.eligibleRowCount, (event.columnNames || []).join(" | ")
      ])
    ];
    const leaderboardEntries = [
      ["id", "captureId", "playerKey", "name", "typeHrid", "categoryHrid", "filterKey", "rank", "value1", "value2", "experienceValue", "noGuildConfirmedAtCapture", "capturedAt"],
      ...(data.leaderboardEntries || []).map((event) => [
        event.id, event.captureId, event.playerKey, event.name, event.typeHrid, event.categoryHrid,
        event.filterKey, event.rank, event.value1, event.value2, event.experienceValue,
        event.noGuildConfirmedAtCapture, event.capturedAt
      ])
    ];
    return {
      players: csv(players),
      profileObservations: csv(observations),
      inviteEvents: csv(invites),
      leaderboardCaptures: csv(leaderboardCaptures),
      leaderboardEntries: csv(leaderboardEntries)
    };
  }

  function downloadText(text, filename, type = "application/json;charset=utf-8") {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const anchor = root.document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.hidden = true;
    root.document.body.append(anchor);
    anchor.click();
    anchor.remove();
    root.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function backupFilename(source, extension = "json") {
    const date = new Date().toISOString().slice(0, 10);
    return `${app.config.appId}-${cleanFilename(source?.characterName)}-${date}-v${app.config.version}.${extension}`;
  }

  app.importExport = Object.freeze({
    cleanFilename,
    stableData,
    sha256,
    createBackup,
    serializeBackup,
    createGuildDirectoryExport,
    validateBackup,
    parseBackupText,
    parseSocialText,
    parseImportText,
    identityMatches,
    previewImport,
    mergeSnapshots,
    csvCell,
    createCsvExports,
    downloadText,
    backupFilename
  });
})(globalThis);

// ---- src/runtime/scheduler.js ----
(function initScheduler(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});

  function frameScheduler(callback) {
    let frame = 0;
    let isTimeout = false;
    let destroyed = false;
    function request() {
      if (destroyed || frame) return;
      if (typeof root.requestAnimationFrame === "function") {
        isTimeout = false;
        frame = root.requestAnimationFrame(() => {
          frame = 0;
          if (!destroyed) callback();
        });
      } else {
        isTimeout = true;
        frame = root.setTimeout(() => {
          frame = 0;
          if (!destroyed) callback();
        }, 16);
      }
    }
    function destroy() {
      destroyed = true;
      if (frame) {
        if (isTimeout) root.clearTimeout?.(frame);
        else root.cancelAnimationFrame?.(frame);
      }
      frame = 0;
    }
    return { request, destroy };
  }

  app.scheduler = Object.freeze({ frameScheduler });
})(globalThis);

// ---- src/runtime/display-preferences.js ----
(function initDisplayPreferences(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const defaults = Object.freeze({ leaderboard: true, chat: true, social: true, chatUnqueriedOnly: false });

  function normalize(value) {
    return {
      leaderboard: value?.leaderboard !== false,
      chat: value?.chat !== false,
      social: value?.social !== false,
      chatUnqueriedOnly: value?.chatUnqueriedOnly === true
    };
  }

  function createStore(storage, key) {
    function load() {
      try {
        return normalize(JSON.parse(storage?.getItem(key) || "null"));
      } catch (_error) {
        return normalize(defaults);
      }
    }

    function save(value) {
      const next = normalize(value);
      try {
        storage?.setItem(key, JSON.stringify(next));
      } catch (_error) {
        // The current session still uses the selected values when storage is unavailable.
      }
      return next;
    }

    return Object.freeze({ load, save });
  }

  app.displayPreferences = Object.freeze({ defaults, normalize, createStore });
})(globalThis);

// ---- src/runtime/release-info.js ----
(function initReleaseInfo(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const REPOSITORY = "https://github.com/LaYuDr/mwi-guild-invite-tracker";
  const API_URL = "https://api.github.com/repos/LaYuDr/mwi-guild-invite-tracker/releases/latest";
  const ASSET_NAME = "mwi-guild-invite-tracker.user.js";
  const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

  function compareVersions(left, right) {
    if (!VERSION_PATTERN.test(left) || !VERSION_PATTERN.test(right)) throw new Error("Invalid version");
    const a = left.split(".").map(BigInt);
    const b = right.split(".").map(BigInt);
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
    }
    return 0;
  }

  function parseRelease(value) {
    const tag = value?.tag_name;
    const version = typeof tag === "string" && tag.startsWith("v") ? tag.slice(1) : "";
    if (value?.draft || value?.prerelease || !VERSION_PATTERN.test(version)) throw new Error("Invalid release");
    const installUrl = `${REPOSITORY}/releases/download/${tag}/${ASSET_NAME}`;
    if (!Array.isArray(value.assets) || !value.assets.some((asset) =>
      asset.name === ASSET_NAME && asset.browser_download_url === installUrl
    )) throw new Error("Missing install asset");
    return { version, installUrl };
  }

  function createChecker(options = {}) {
    const fetchImpl = options.fetchImpl || root.fetch?.bind(root);
    const now = options.now || Date.now;
    const ttl = options.cacheTtlMs ?? 5 * 60 * 1000;
    const timeoutMs = options.timeoutMs ?? 8000;
    let cached = null;
    let pending = null;

    async function request() {
      if (typeof fetchImpl !== "function") throw new Error("Update check unavailable");
      const controller = new root.AbortController();
      let timer;
      try {
        const release = await Promise.race([
          (async () => {
            const response = await fetchImpl(API_URL, {
              cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal
            });
            if (!response?.ok) throw new Error("Update request failed");
            return parseRelease(await response.json());
          })(),
          new Promise((_, reject) => {
            timer = root.setTimeout(() => {
              controller.abort();
              reject(new Error("Update request timed out"));
            }, timeoutMs);
          })
        ]);
        cached = { release, at: now() };
        return release;
      } finally {
        root.clearTimeout(timer);
      }
    }

    function latest(force = false) {
      if (pending) return pending;
      if (!force && cached && now() - cached.at < ttl) return Promise.resolve(cached.release);
      pending = request().finally(() => { pending = null; });
      return pending;
    }

    return { latest };
  }

  app.releaseInfo = Object.freeze({ API_URL, compareVersions, parseRelease, createChecker });
})(globalThis);

// ---- src/ui/dom.js ----
(function initDom(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const dateFormatters = new Map();

  function element(tag, options = {}, children = []) {
    const node = root.document.createElement(tag);
    if (options.className) node.className = options.className;
    if (options.text != null) node.textContent = String(options.text);
    if (options.type) node.type = options.type;
    if (options.title) node.title = options.title;
    for (const [name, value] of Object.entries(options.attributes || {})) {
      if (value != null) node.setAttribute(name, String(value));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child) node.append(child);
    }
    return node;
  }

  function clear(node) {
    node.replaceChildren();
    return node;
  }

  const DEFAULT_DATE_OPTIONS = Object.freeze({
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });

  function formatDate(value, language, options) {
    const timestamp = value ? Date.parse(value) : Number.NaN;
    if (!Number.isFinite(timestamp)) return "—";
    const locale = language === "zh" ? "zh-CN" : "en-US";
    const customKeys = options && typeof options === "object" ? Object.keys(options) : [];
    const key = customKeys.length
      ? JSON.stringify([locale, Object.entries({ ...DEFAULT_DATE_OPTIONS, ...options }).sort(([a], [b]) => a.localeCompare(b))])
      : locale;
    let formatter = dateFormatters.get(key);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, customKeys.length ? { ...DEFAULT_DATE_OPTIONS, ...options } : DEFAULT_DATE_OPTIONS);
      // Bound the cache even if callers introduce many custom formats.
      if (dateFormatters.size >= 32) dateFormatters.delete(dateFormatters.keys().next().value);
      dateFormatters.set(key, formatter);
    }
    return formatter.format(new Date(timestamp));
  }

  function listen(node, type, handler, options) {
    node.addEventListener(type, handler, options);
    return () => node.removeEventListener(type, handler, options);
  }

  app.dom = Object.freeze({ element, clear, formatDate, listen });
})(globalThis);

// ---- src/ui/styles.js ----
(function initStyles(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const css = `
    :root {
      --mwi-git-space: #202238;
      --mwi-git-panel: #24253c;
      --mwi-git-panel-2: #343650;
      --mwi-git-metal: #474969;
      --mwi-git-text: #f4f5ff;
      --mwi-git-muted: #c9cbeb;
      --mwi-git-scan: #77f3d0;
      --mwi-git-warning: #e5a94d;
      --mwi-git-error: #e46f61;
      --mwi-git-shield: #7299c7;
      --mwi-git-shadow: rgba(0, 0, 0, 0.46);
    }
    #mwi-git-launcher {
      position: fixed;
      right: 18px;
      bottom: 72px;
      z-index: 2147483000;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 40px;
      padding: 0 14px 0 11px;
      border: 1px solid var(--mwi-git-metal);
      border-radius: 9px;
      color: var(--mwi-git-text);
      background: linear-gradient(135deg, #162438 0%, #111b28 100%);
      box-shadow: 0 10px 30px var(--mwi-git-shadow), inset 0 1px rgba(255,255,255,.05);
      font: 600 13px/1.2 inherit;
      letter-spacing: .03em;
      cursor: pointer;
    }
    #mwi-git-launcher[hidden] { display: none; }
    #mwi-git-launcher::before {
      content: "";
      width: 9px;
      height: 9px;
      border: 1px solid var(--mwi-git-scan);
      border-radius: 50%;
      box-shadow: 0 0 0 3px rgba(76,201,192,.10), 0 0 12px rgba(76,201,192,.5);
    }
    #mwi-git-launcher:hover { border-color: var(--mwi-git-scan); }
    #mwi-git-launcher:focus-visible,
    .mwi-git-panel button:focus-visible,
    .mwi-git-panel input:focus-visible,
    .mwi-git-panel select:focus-visible,
    .mwi-git-guild-marker:focus-visible,
    .mwi-git-leaderboard-filter-toggle:focus-visible {
      outline: 2px solid var(--mwi-git-scan);
      outline-offset: 2px;
    }
    .mwi-git-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483001;
      display: grid;
      justify-items: end;
      background: rgba(5, 9, 15, .62);

    }
    .mwi-git-backdrop[hidden] { display: none; }
    .mwi-git-panel {
      width: min(980px, calc(100vw - 24px));
      height: 100%;
      color: var(--mwi-git-text);
      background: var(--mwi-git-space);
      color-scheme: dark;
      container-type: inline-size;
      border-left: 1px solid var(--mwi-git-metal);
      box-shadow: -22px 0 60px var(--mwi-git-shadow);
      font-family: inherit;
      overflow: hidden;
      animation: mwi-git-enter 170ms ease-out;
    }
    .mwi-git-panel[hidden] { display: none; }
    .mwi-git-panel ::selection { color: #081316; background: rgba(87,213,202,.86); }
    .mwi-git-panel * { scrollbar-width: thin; scrollbar-color: var(--mwi-git-metal) transparent; }
    .mwi-git-panel *::-webkit-scrollbar { width: 7px; height: 7px; }
    .mwi-git-panel *::-webkit-scrollbar-thumb { border-radius: 8px; background: var(--mwi-git-metal); }
    .mwi-git-panel *::-webkit-scrollbar-track { background: transparent; }
    [data-mwi-git-tab="true"] { user-select: none; pointer-events: auto !important; cursor: pointer !important; }
    .mwi-git-panel--native {
      position: relative;
      z-index: 0;
      box-sizing: border-box;
      flex: 1;
      width: 100%;
      min-width: 0;
      min-height: 0;
      height: 100%;
      margin: 0;
      border: 0;
      background: transparent;
      box-shadow: none;
      overflow: hidden;
      animation: none;
      container-type: inline-size;
    }
    @keyframes mwi-git-enter { from { transform: translateX(18px); opacity: .7; } }
    .mwi-git-shell { height: 100%; display: flex; flex-direction: column; gap: 8px; box-sizing: border-box; padding: 12px; overflow-y: auto; }
    .mwi-git-shell > :not(.mwi-git-workspace) { flex-shrink: 0; }
    .mwi-git-workspace { flex: 1; min-height: 520px; display: grid; grid-template-rows: 220px minmax(260px, 1fr); gap: 8px; }
    .mwi-git-unqueried { display: flex; min-width: 0; min-height: 0; flex-direction: column; gap: 8px; padding: 8px 12px; border: 1px solid var(--mwi-git-metal); border-radius: 6px; background: var(--mwi-git-panel); overflow: auto; }
    .mwi-git-unqueried > :not(.mwi-git-unqueried-list) { flex-shrink: 0; }
    .mwi-git-unqueried-heading { margin: 0; color: var(--mwi-git-muted); font-size: 12px; }
    .mwi-git-unqueried-rules { font-size: 11px; color: var(--mwi-git-muted); }
    .mwi-git-unqueried-rules summary { cursor: pointer; padding: 4px 0; }
    .mwi-git-unqueried-rules[open] { max-height: 110px; overflow: auto; }
    .mwi-git-query-result { margin: 0; padding: 8px 12px; color: var(--mwi-git-scan); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
    .mwi-git-list-pane[data-collapsed="true"] > .mwi-git-query-result { display: none; }
    @container (min-width: 1100px) {
      .mwi-git-workspace { min-height: 260px; grid-template-columns: minmax(240px, 28%) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
    }
    .mwi-git-unqueried-help, .mwi-git-unqueried-status { margin: 0; color: var(--mwi-git-muted); font-size: 12px; line-height: 1.5; }
    .mwi-git-unqueried-list { flex: 1; min-height: 56px; overscroll-behavior: contain; overflow-y: auto; }
    .mwi-git-unqueried-row { display: flex; align-items: center; gap: 10px; min-height: 56px; padding: 6px 2px; border-bottom: 1px solid var(--mwi-git-metal); }
    .mwi-git-unqueried-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
    .mwi-git-unqueried-info strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mwi-git-unqueried-info span { color: var(--mwi-git-muted); font-size: 12px; overflow-wrap: anywhere; line-height: 1.5; }
    .mwi-git-unqueried-row button { flex-shrink: 0; }
    .mwi-git-unqueried-row button[aria-disabled="true"] { opacity: .6; cursor: wait; }
    .mwi-git-unqueried-pagination { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
    .mwi-git-unqueried-pagination[hidden] { display: none; }
    .mwi-git-header {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 0 0 8px;
      border-bottom: 1px solid var(--mwi-git-metal);
      background: transparent;
    }
    .mwi-git-panel--native .mwi-git-header { gap: 7px; }
    .mwi-git-title-block { min-width: 0; flex: 1; }
    .mwi-git-title { margin: 0; font-size: 17px; line-height: 1.2; letter-spacing: .01em; }
    .mwi-git-header-meta { display: flex; flex-wrap: wrap; min-width: 0; align-items: center; gap: 6px 10px; margin-top: 4px; color: var(--mwi-git-muted); font-size: 11px; line-height: 1.25; }
    .mwi-git-local { display: none; }
    .mwi-git-identity { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mwi-git-version-status { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--mwi-git-muted); font-size: 12px; line-height: 1.5; font-variant-numeric: tabular-nums; }
    .mwi-git-version-check { border: 0; padding: 4px; color: var(--mwi-git-muted); background: transparent; font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
    .mwi-git-version-check:hover, .mwi-git-update-link:hover { color: var(--mwi-git-text); }
    .mwi-git-version-check:disabled { opacity: .6; cursor: wait; }
    .mwi-git-update-link { color: var(--mwi-git-scan); font-weight: 600; padding: 4px; text-decoration: underline; text-underline-offset: 3px; }
    .mwi-git-version-check:focus-visible, .mwi-git-update-link:focus-visible { outline: 2px solid var(--mwi-git-scan); outline-offset: 2px; }
    .mwi-git-version { flex: 0 0 auto; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .mwi-git-icon-button,
    .mwi-git-button {
      border: 1px solid var(--mwi-git-metal);
      border-radius: 5px;
      color: var(--mwi-git-text);
      background: var(--mwi-git-panel-2);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mwi-git-icon-button { width: 30px; height: 30px; font-size: 17px; }
    .mwi-git-button { min-height: 30px; padding: 0 9px; }
    .mwi-git-button:hover, .mwi-git-icon-button:hover { border-color: var(--mwi-git-scan); background: #414461; }
    .mwi-git-button:disabled { opacity: .5; cursor: not-allowed; }
    .mwi-git-button--danger { color: #ffd7d2; border-color: rgba(228,111,97,.55); }
    .mwi-git-settings-button { min-height: 28px; white-space: nowrap; }
    .mwi-git-settings-button[aria-expanded="true"] { color: var(--mwi-git-scan); border-color: rgba(87,213,202,.58); }
    .mwi-git-display-settings {
      display: grid;
      grid-template-columns: 1fr;
      align-items: center;
      gap: 6px 14px;
      padding: 7px 14px;
      border: 1px solid var(--mwi-git-metal);
      border-radius: 5px;
      background: var(--mwi-git-panel);
    }
    .mwi-git-display-settings[hidden] { display: none; }
    .mwi-git-display-settings h3 { margin: 0; color: var(--mwi-git-muted); font-size: 12px; }
    .mwi-git-switch-row { display: flex; min-height: 30px; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; cursor: pointer; }
    .mwi-git-chat-filter-setting, .mwi-git-chat-filter-hint { grid-column: 1 / -1; }
    .mwi-git-chat-filter-hint { margin: 0; color: var(--mwi-git-muted); font-size: 11px; line-height: 1.5; }
    .mwi-git-chat-filtered-message { display: none !important; }
    .mwi-git-switch {
      position: relative;
      box-sizing: border-box;
      width: 30px;
      height: 17px;
      flex: 0 0 auto;
      margin: 0;
      border: 1px solid var(--mwi-git-metal);
      border-radius: 999px;
      appearance: none;
      background: #292a46;
      cursor: pointer;
      transition: border-color 140ms ease, background 140ms ease;
    }
    .mwi-git-switch::after {
      content: "";
      position: absolute;
      top: 3px;
      left: 3px;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--mwi-git-muted);
      transition: transform 140ms ease, background 140ms ease;
    }
    .mwi-git-switch:checked { border-color: var(--mwi-git-scan); background: rgba(76,201,192,.18); }
    .mwi-git-switch:checked::after { background: var(--mwi-git-scan); transform: translateX(13px); }
    .mwi-git-collapsible { min-width: 0; border: 1px solid var(--mwi-git-metal); border-radius: 5px; overflow: hidden; background: var(--mwi-git-panel); }
    .mwi-git-section-toggle {
      box-sizing: border-box;
      width: 100%;
      min-height: 34px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 12px;
      border: 0;
      color: var(--mwi-git-muted);
      background: #292a46;
      font: inherit;
      font-size: 12px;
      font-weight: 650;
      letter-spacing: .04em;
      text-align: left;
      cursor: pointer;
    }
    .mwi-git-section-toggle:hover { color: var(--mwi-git-text); background: #343650; }
    .mwi-git-section-chevron {
      flex: 0 0 auto;
      width: 7px;
      height: 7px;
      margin-top: -3px;
      border-right: 1.5px solid currentColor;
      border-bottom: 1.5px solid currentColor;
      transform: rotate(45deg);
      transition: transform 140ms ease;
    }
    .mwi-git-panel [data-collapsed="true"] > .mwi-git-section-toggle .mwi-git-section-chevron { margin-top: 2px; transform: rotate(-45deg); }
    .mwi-git-collapsible > [hidden],
    .mwi-git-list-pane > [hidden],
    .mwi-git-detail-pane > [hidden] { display: none !important; }
    .mwi-git-toolbar {
      display: grid;
      grid-template-columns: minmax(170px, 1.35fr) repeat(3, minmax(112px, .8fr));
      gap: 6px;
      padding: 8px 14px;
      background: var(--mwi-git-panel);
    }
    .mwi-git-input,
    .mwi-git-select {
      min-width: 0;
      height: 31px;
      padding: 0 9px;
      border: 1px solid var(--mwi-git-metal);
      border-radius: 5px;
      color: var(--mwi-git-text);
      background: #292a46;
      font: inherit;
      font-size: 12px;
    }
    .mwi-git-input { caret-color: var(--mwi-git-scan); }
    .mwi-git-input::placeholder { color: #8394aa; }
    .mwi-git-recruitment { grid-column: 1 / -1; min-width: 0; }
    .mwi-git-recruitment > summary { padding: 7px 0; cursor: pointer; font-size: 12px; font-weight: 600; }
    .mwi-git-recruitment > summary:focus-visible, .mwi-git-dialog button:focus-visible { outline: 2px solid var(--mwi-git-scan); outline-offset: 2px; }
    .mwi-git-recruitment-controls { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .mwi-git-filter-field { display: flex; flex-direction: column; min-width: 0; gap: 4px; font-size: 11px; color: var(--mwi-git-muted); }
    .mwi-git-filter-field > input, .mwi-git-filter-field > select { width: 100%; box-sizing: border-box; }
    .mwi-git-filter-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 10px; }
    .mwi-git-filter-actions button { min-height: 32px; height: auto; white-space: normal; }
    .mwi-git-quick-filters { align-items: center; margin: 0; padding: 8px 14px; }
    .mwi-git-player-search { flex: 0 1 220px; width: 220px; max-width: 100%; margin-inline-start: auto; }
    .mwi-git-quick-filter-help { padding: 0 14px 8px; }
    .mwi-git-filter-help { color: var(--mwi-git-muted); font-size: 11px; line-height: 1.5; margin: 8px 0 0; }
    .mwi-git-detail-followup { font-size: 12px; line-height: 1.5; margin-top: 6px; overflow-wrap: anywhere; }
    .mwi-git-match-reasons { padding-left: 18px; margin: 4px 0; font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; color: var(--mwi-git-muted); }
    .mwi-git-actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 7px 14px; }
    .mwi-git-summary { min-width: 0; margin-left: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .mwi-git-body { flex: 1; min-height: 260px; display: grid; grid-template-columns: minmax(240px, 39%) minmax(0, 1fr); overflow: hidden; border: 1px solid var(--mwi-git-metal); border-radius: 6px; }
    .mwi-git-list-pane, .mwi-git-detail-pane { min-width: 0; min-height: 0; overflow: auto; overscroll-behavior: contain; background: var(--mwi-git-panel); }
    .mwi-git-list-pane:focus-visible, .mwi-git-detail-pane:focus-visible { outline: 2px solid var(--mwi-git-scan); outline-offset: -2px; }
    .mwi-git-list-pane { border-right: 1px solid var(--mwi-git-metal); }
    .mwi-git-list-pane > .mwi-git-section-toggle,
    .mwi-git-detail-pane > .mwi-git-section-toggle { position: sticky; top: 0; z-index: 2; }
    .mwi-git-detail-content { min-height: 0; }
    .mwi-git-body[data-players-collapsed="true"] { grid-template-columns: minmax(120px, 20%) minmax(0, 1fr); }
    .mwi-git-body[data-timeline-collapsed="true"] { grid-template-columns: minmax(0, 1fr) minmax(120px, 20%); }
    .mwi-git-body[data-players-collapsed="true"][data-timeline-collapsed="true"] { grid-template-columns: 1fr 1fr; align-content: start; }
    .mwi-git-player {
      box-sizing: border-box;
      width: 100%;
      height: 49px;
      display: grid;
      grid-template-columns: 8px minmax(0, 1fr);
      gap: 8px;
      align-items: center;
      padding: 8px 12px;
      border: 0;
      border-bottom: 1px solid #3f4160;
      color: inherit;
      background: transparent;
      text-align: left;
      cursor: pointer;
    }
    .mwi-git-player-spacer { width: 1px; pointer-events: none; }
    .mwi-git-player:hover { background: rgba(76,201,192,.055); }
    .mwi-git-player[aria-selected="true"] { background: #2a3a45; box-shadow: inset 1px 0 var(--mwi-git-scan); }
    .mwi-git-player-dot { grid-column: 1; display: block; width: 6px; height: 6px; border-radius: 50%; background: #818b9d; }
    [data-status="no_guild"][data-engagement-state="offline"] .mwi-git-player-dot,
    [data-status="no_guild"][data-engagement-state="insufficient"] .mwi-git-player-dot { background: #ef9a4b; box-shadow: 0 0 8px rgba(239,154,75,.38); }
    [data-engagement-state="online"] .mwi-git-player-dot,
    [data-status="no_guild"][data-profile-online="true"] .mwi-git-player-dot { background: #48d087; box-shadow: 0 0 9px rgba(72,208,135,.45); }
    [data-status="has_guild"] .mwi-git-player-dot { background: #ef646f; box-shadow: none; }
    [data-status="invited"] .mwi-git-player-dot { background: var(--mwi-git-warning); box-shadow: none; }
    [data-status="invite_failed"] .mwi-git-player-dot { background: var(--mwi-git-error); box-shadow: none; }
    [data-state="ironcow"] .mwi-git-player-dot,
    [data-state="joined"] .mwi-git-player-dot,
    [data-state="social_offline"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="ironcow"],
    .mwi-git-player-dot[data-state="joined"],
    .mwi-git-player-dot[data-state="social_offline"] { background: #ef646f; box-shadow: none; }
    [data-state="own_guild"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="own_guild"] { background: #aa83f2; box-shadow: 0 0 8px rgba(170,131,242,.35); }
    [data-state="online"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="online"] { background: #48d087; box-shadow: 0 0 9px rgba(72,208,135,.45); }
    [data-state="offline"] .mwi-git-player-dot,
    [data-state="insufficient"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="offline"],
    .mwi-git-player-dot[data-state="insufficient"] { background: #ef9a4b; box-shadow: 0 0 8px rgba(239,154,75,.38); }
    [data-state="inviting"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="inviting"] { background: #efbf4d; box-shadow: none; }
    [data-state="unknown"] .mwi-git-player-dot,
    .mwi-git-player-dot[data-state="unknown"] { background: #818b9d; box-shadow: none; }
    .mwi-git-player-copy { grid-column: 2; min-width: 0; }
    .mwi-git-player-headline { display: flex; align-items: baseline; gap: 8px; min-width: 0; line-height: 15px; }
    .mwi-git-player-name { display: block; min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; font-size: 12px; }
    .mwi-git-total-level { flex: 0 0 auto; color: var(--mwi-git-muted); font-size: 11px; font-weight: 500; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .mwi-git-player-meta { display: block; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--mwi-git-muted); font-size: 11px; line-height: 14px; }
    .mwi-git-empty { padding: 24px 18px; color: var(--mwi-git-muted); font-size: 12px; line-height: 1.6; text-align: center; }
    .mwi-git-detail-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 10px 14px; border-bottom: 1px solid #3f4160; }
    .mwi-git-detail-summary { min-width: 0; flex: 1 1 160px; }
    .mwi-git-detail-head > .mwi-git-button { flex: 0 0 auto; }
    .mwi-git-detail-head h3 { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; margin: 0; font-size: 15px; }
    .mwi-git-profile-link {
      max-width: 100%;
      padding: 0;
      border: 0;
      color: inherit;
      background: transparent;
      font: inherit;
      font-weight: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }
    .mwi-git-profile-link:hover { color: var(--mwi-git-scan); text-decoration: underline; text-underline-offset: 2px; }
    .mwi-git-detail-guild, .mwi-git-detail-checked { margin-top: 4px; color: var(--mwi-git-muted); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
    .mwi-git-timeline { position: relative; margin: 0; padding: 8px 14px 20px 33px; list-style: none; }
    .mwi-git-timeline-pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 0 14px 14px; color: var(--mwi-git-muted); font-size: 11px; }
    .mwi-git-timeline::before { content: ""; position: absolute; top: 11px; bottom: 15px; left: 19px; width: 1px; background: linear-gradient(var(--mwi-git-scan), rgba(87,213,202,.10)); }
    .mwi-git-event { position: relative; margin: 0; padding: 8px 0 9px; border-bottom: 1px solid #3f4160; }
    .mwi-git-event::before { content: ""; position: absolute; left: -17px; top: 13px; width: 6px; height: 6px; border: 2px solid var(--mwi-git-space); border-radius: 50%; background: var(--mwi-git-scan); box-shadow: 0 0 0 1px var(--mwi-git-scan); }
    .mwi-git-event--invite::before { background: var(--mwi-git-warning); box-shadow: 0 0 0 1px var(--mwi-git-warning); }
    .mwi-git-event--invite[data-outcome="already_in_guild"]::before { background: var(--mwi-git-error); box-shadow: 0 0 0 1px var(--mwi-git-error); }
    .mwi-git-event-title { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; font-weight: 700; }
    .mwi-git-event-time { color: var(--mwi-git-muted); font: 10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }
    .mwi-git-event-detail { margin-top: 3px; color: var(--mwi-git-muted); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
    .mwi-git-guild-marker {
      --mwi-git-marker-size: 1.2em;
      position: relative;
      display: inline-block;
      box-sizing: border-box;
      width: var(--mwi-git-marker-size);
      height: var(--mwi-git-marker-size);
      margin-inline-end: .35em;
      border: calc(var(--mwi-git-marker-size) * .1) solid currentColor;
      border-radius: 50%;
      color: #818b9d;
      background: #101722;
      box-shadow: 0 2px 8px rgba(0,0,0,.42), inset 0 0 0 2px rgba(255,255,255,.06);
      vertical-align: -.16em;
      cursor: pointer;
      flex: 0 0 auto;
    }
    [class*="ChatMessage_chatMessage__"] .mwi-git-chat-timestamp {
      display: inline-block;
      inline-size: auto;
      font-variant-numeric: tabular-nums;
      font-kerning: none;
      white-space: nowrap;
    }
    .mwi-git-guild-marker--chat { --mwi-git-marker-size: 1.2em; }
    [class*="ChatMessage_name__"]:has(> .mwi-git-guild-marker--chat) { display: inline; }
    .mwi-git-tooltip {
      position: fixed;
      z-index: 2147483647;
      width: max-content;
      max-width: min(320px, calc(100vw - 16px));
      max-height: min(240px, calc(100vh - 16px));
      box-sizing: border-box;
      padding: 6px 8px;
      border: 1px solid rgba(126, 149, 177, .5);
      border-radius: 5px;
      color: var(--mwi-git-text);
      background: #24253c;
      box-shadow: 0 4px 14px rgba(0, 0, 0, .45);
      font: 11px/1.45 ui-sans-serif, system-ui, sans-serif;
      text-align: left;
      white-space: pre-line;
      overflow-wrap: anywhere;
      overflow-y: auto;
      overscroll-behavior: contain;
      transform: none;
      pointer-events: none;
    }
    .mwi-git-tooltip[hidden] { display: none; }
    .mwi-git-guild-marker::after {
      content: "";
      position: absolute;
      inset: 24%;
      border-radius: 50%;
      background: currentColor;
    }
    .mwi-git-guild-marker[data-state="social_offline"],
    .mwi-git-guild-marker[data-state="ironcow"],
    .mwi-git-guild-marker[data-state="joined"] { color: #ef646f; }
    .mwi-git-guild-marker[data-state="own_guild"] { color: #aa83f2; }
    .mwi-git-guild-marker[data-state="online"] { color: #48d087; }
    .mwi-git-guild-marker[data-state="offline"],
    .mwi-git-guild-marker[data-state="insufficient"] { color: #ef9a4b; }
    .mwi-git-guild-marker[data-state="inviting"] { color: #efbf4d; }
    .mwi-git-guild-marker[data-state="unknown"] { color: #818b9d; }
    .mwi-git-marker-host--leaderboard,
    .mwi-git-marker-host--social { white-space: nowrap; }
    .mwi-git-leaderboard-filter-host { position: relative !important; }
    .mwi-git-leaderboard-filter-toggle {
      z-index: 4;
      display: inline-flex;
      box-sizing: border-box;
      max-width: 210px;
      min-height: 36px;
      align-items: center;
      gap: 8px;
      padding: 7px 11px;
      border: 1px solid #686f91;
      border-radius: 4px;
      color: #e8e9f0;
      background: #2d2e49;
      box-shadow: 0 4px 12px rgba(0,0,0,.28);
      font: 600 14px/1.25 inherit;
      text-align: start;
      cursor: pointer;
    }
    .mwi-git-leaderboard-filter-toggle[data-placement="side"] {
      position: absolute;
      top: var(--mwi-git-filter-top);
      inset-inline-end: var(--mwi-git-filter-inline-end);
    }
    .mwi-git-leaderboard-filter-toggle[data-placement="top"] {
      position: relative;
      align-self: flex-start;
      margin: 6px 0;
    }
    .mwi-git-leaderboard-filter-toggle:hover { background: #383a5a; }
    .mwi-git-leaderboard-filter-toggle[aria-pressed="true"] {
      border-color: #7184dc;
      background: #485dbb;
    }
    .mwi-git-leaderboard-filter-track {
      position: relative;
      width: 30px;
      height: 17px;
      border-radius: 999px;
      background: #171a29;
      box-shadow: inset 0 0 0 1px rgba(255,255,255,.18);
      flex: 0 0 auto;
    }
    .mwi-git-leaderboard-filter-track::after {
      content: "";
      position: absolute;
      top: 3px;
      left: 3px;
      width: 11px;
      height: 11px;
      border-radius: 50%;
      background: #aeb4c7;
    }
    .mwi-git-leaderboard-filter-toggle[aria-pressed="true"] .mwi-git-leaderboard-filter-track::after {
      left: 16px;
      background: #fff;
    }
    .mwi-git-leaderboard-row-filtered { display: none !important; }
    .mwi-git-invite-age-cell {
      position: relative !important;
      padding-inline-end: 5em !important;
    }
    .mwi-git-invite-age {
      position: absolute;
      inset-inline-end: .75em;
      top: 50%;
      min-width: 4em;
      transform: translateY(-50%);
      color: var(--mwi-git-warning);
      font: 700 .82em/1 ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      text-align: end;
      white-space: nowrap;
      cursor: help;
    }
    .mwi-git-dialog-backdrop { position: fixed; inset: 0; z-index: 2147483010; display: grid; place-items: center; padding: 18px; background: rgba(5,9,15,.76); }
    .mwi-git-dialog { box-sizing: border-box; width: min(500px, 100%); max-height: 85vh; overflow: auto; padding: 16px; border: 1px solid var(--mwi-git-metal); border-radius: 8px; color: var(--mwi-git-text); background: var(--mwi-git-panel); box-shadow: 0 24px 70px var(--mwi-git-shadow); }
    .mwi-git-dialog p, .mwi-git-conflicts { font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
    .mwi-git-conflicts { padding-left: 18px; max-height: 150px; overflow: auto; }
    .mwi-git-dialog h2 { margin: 0 0 10px; font-size: 16px; }
    .mwi-git-preview { display: grid; grid-template-columns: minmax(80px, auto) minmax(0, 1fr); gap: 6px 14px; margin: 10px 0; padding: 10px 0; border-block: 1px solid #3f4160; font-size: 11px; }
    .mwi-git-preview > :nth-child(odd) { color: var(--mwi-git-muted); font-weight: 500; }
    .mwi-git-preview > :nth-child(even) { overflow-wrap: anywhere; text-align: right; }
    .mwi-git-warning { color: #ffd99c; font-size: 12px; line-height: 1.5; }
    .mwi-git-dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 7px; margin-top: 14px; padding: 8px 0; position: sticky; bottom: -16px; background: var(--mwi-git-panel); }
    .mwi-git-toast { position: fixed; right: 18px; bottom: 124px; z-index: 2147483020; max-width: min(420px, calc(100vw - 36px)); padding: 11px 14px; border: 1px solid var(--mwi-git-metal); border-radius: 7px; color: var(--mwi-git-text); background: var(--mwi-git-panel-2); box-shadow: 0 14px 36px var(--mwi-git-shadow); font-size: 12px; }
    @container (max-width: 600px) {
      .mwi-git-body { grid-template-columns: 1fr; grid-template-rows: minmax(130px, 40%) minmax(0, 1fr); }
      .mwi-git-body[data-players-collapsed="true"] { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
      .mwi-git-body[data-timeline-collapsed="true"] { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; }
      .mwi-git-body[data-players-collapsed="true"][data-timeline-collapsed="true"] { grid-template-columns: 1fr; grid-template-rows: auto auto; }
      .mwi-git-list-pane { border-right: 0; border-bottom: 1px solid var(--mwi-git-metal); }
      .mwi-git-toolbar { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 8px; }
      .mwi-git-player-search { flex-basis: 100%; width: 100%; }
      .mwi-git-header-meta { font-size: 10px; gap: 4px 6px; }
      .mwi-git-shell { padding: 10px; }
      .mwi-git-actions { padding: 8px; }
      .mwi-git-button { min-height: 32px; }
    }
    @container (max-width: 350px) {
      .mwi-git-shell { padding: 8px; }
      .mwi-git-title { font-size: 15px; }
      .mwi-git-identity { max-width: 100px; }
      .mwi-git-summary { flex-basis: 100%; font-size: 10px; }
      .mwi-git-event-title { flex-wrap: wrap; gap: 4px; }
    }
    @media (max-width: 760px) {
      .mwi-git-panel:not(.mwi-git-panel--native) { width: 100vw; }
    }
    @media (prefers-reduced-motion: reduce) {
      .mwi-git-panel { animation: none; }
      .mwi-git-panel *, .mwi-git-panel *::before, .mwi-git-panel *::after { scroll-behavior: auto !important; transition: none !important; }
    }
  `;

  function installStyles() {
    if (root.document.getElementById("mwi-git-styles")) return;
    const style = root.document.createElement("style");
    style.id = "mwi-git-styles";
    style.textContent = css;
    (root.document.head || root.document.documentElement).append(style);
  }

  app.styles = Object.freeze({ css, installStyles });
})(globalThis);

// ---- src/ui/tooltip.js ----
(function initTooltip(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const VIEWPORT_GUTTER = 8;
  const GAP = 8;
  let tooltip = null;
  let activeMarker = null;
  let positionFrame = 0;

  function tooltipPositionFor(anchorRect, tooltipRect, viewport) {
    const width = Number(viewport?.width) || 0;
    const height = Number(viewport?.height) || 0;
    const tooltipWidth = Number(tooltipRect?.width) || 0;
    const tooltipHeight = Number(tooltipRect?.height) || 0;
    if (!anchorRect || !width || !height) return { left: 0, top: 0, placement: "bottom" };

    const topSpace = Math.max(0, anchorRect.top - GAP - VIEWPORT_GUTTER);
    const bottomSpace = Math.max(0, height - anchorRect.bottom - GAP - VIEWPORT_GUTTER);
    const placement = topSpace >= tooltipHeight || topSpace >= bottomSpace ? "top" : "bottom";
    const left = Math.max(
      VIEWPORT_GUTTER,
      Math.min(anchorRect.left, width - tooltipWidth - VIEWPORT_GUTTER)
    );
    const top = placement === "top"
      ? Math.max(VIEWPORT_GUTTER, anchorRect.top - GAP - tooltipHeight)
      : Math.min(height - tooltipHeight - VIEWPORT_GUTTER, anchorRect.bottom + GAP);
    return { left: Math.round(left), top: Math.round(top), placement };
  }

  function ensure() {
    if (tooltip?.isConnected) return tooltip;
    if (!root.document.body) return null;
    tooltip = root.document.createElement("div");
    tooltip.id = "mwi-git-tooltip";
    tooltip.className = "mwi-git-tooltip";
    tooltip.setAttribute("role", "tooltip");
    tooltip.hidden = true;
    root.document.body.append(tooltip);
    return tooltip;
  }

  function position() {
    if (!activeMarker?.isConnected || !tooltip || tooltip.hidden) return;
    const placement = tooltipPositionFor(
      activeMarker.getBoundingClientRect(),
      tooltip.getBoundingClientRect(),
      { width: root.innerWidth, height: root.innerHeight }
    );
    tooltip.style.left = `${placement.left}px`;
    tooltip.style.top = `${placement.top}px`;
  }

  function show(marker) {
    const content = String(marker?.dataset?.tooltip || "").trim();
    const node = ensure();
    if (!node || !content) return;
    activeMarker = marker;
    node.textContent = content;
    node.hidden = false;
    node.style.visibility = "hidden";
    position();
    node.style.visibility = "";
    marker.setAttribute("aria-describedby", node.id);
  }

  function hide(marker = activeMarker) {
    if (!activeMarker || (marker && marker !== activeMarker)) return;
    activeMarker.removeAttribute("aria-describedby");
    activeMarker = null;
    if (tooltip) tooltip.hidden = true;
  }

  function markerFor(node) {
    return node?.closest?.(".mwi-git-guild-marker") || null;
  }

  function schedulePosition() {
    if (!activeMarker || !tooltip || tooltip.hidden || positionFrame) return;
    if (typeof root.requestAnimationFrame === "function") {
      positionFrame = root.requestAnimationFrame(() => {
        positionFrame = 0;
        position();
      });
    } else {
      position();
    }
  }

  function handleMouseOver(event) {
    const marker = markerFor(event.target);
    if (!marker || marker.contains(event.relatedTarget)) return;
    show(marker);
  }
  function handleMouseOut(event) {
    const marker = markerFor(event.target);
    if (!marker || marker.contains(event.relatedTarget)) return;
    hide(marker);
  }
  function handleFocusIn(event) {
    const marker = markerFor(event.target);
    if (marker) show(marker);
  }
  function handleFocusOut(event) {
    const marker = markerFor(event.target);
    if (!marker || marker.contains(event.relatedTarget)) return;
    hide(marker);
  }

  root.document.addEventListener("mouseover", handleMouseOver, true);
  root.document.addEventListener("mouseout", handleMouseOut, true);
  root.document.addEventListener("focusin", handleFocusIn, true);
  root.document.addEventListener("focusout", handleFocusOut, true);
  root.addEventListener("resize", schedulePosition, { passive: true });
  root.addEventListener("scroll", schedulePosition, { capture: true, passive: true });

  function destroy() {
    if (positionFrame) {
      root.cancelAnimationFrame?.(positionFrame);
      positionFrame = 0;
    }
    hide();
    root.document?.removeEventListener?.("mouseover", handleMouseOver, true);
    root.document?.removeEventListener?.("mouseout", handleMouseOut, true);
    root.document?.removeEventListener?.("focusin", handleFocusIn, true);
    root.document?.removeEventListener?.("focusout", handleFocusOut, true);
    root.removeEventListener?.("resize", schedulePosition);
    root.removeEventListener?.("scroll", schedulePosition, true);
    tooltip?.remove?.();
    tooltip = null;
  }

  app.tooltip = Object.freeze({ tooltipPositionFor, position, hide, destroy });
})(globalThis);

// ---- src/ui/sidebar-integration.js ----
// Generated from the planning assistant's control/shared/sidebar-integration.js by scripts/sync-plugin-shared-modules.mjs.
(function initSidebarIntegration(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const SIDEBAR_LABELS = Object.freeze({
    zh: Object.freeze([
      "库存",
      "装备",
      "技能",
      "护符",
      "配装",
      "房屋",
      "收获",
      "护身符",
      "符咒",
      "庫存",
      "裝備",
      "護符",
      "護身符",
      "配裝",
      "收穫",
    ]),
    en: Object.freeze([
      "Inventory",
      "Equipment",
      "Abilities",
      "Talismans",
      "Loadouts",
      "Loadout",
      "Skills",
      "House",
      "Harvest",
      "Gathering",
    ]),
  });
  const OTHER_LOCALE_LABELS = Object.freeze([
    "Inventario",
    "Equipo",
    "Habilidades",
    "Casa",
    "Equipamientos",
    "Inventaire",
    "Équipement",
    "Capacités",
    "Maison",
    "Tenues",
    "所持品",
    "装備",
    "アビリティ",
    "ハウス",
    "ロードアウト",
    "인벤토리",
    "장비",
    "어빌리티",
    "하우스",
    "로드아웃",
    "Inventário",
    "Equipamento",
    "Técnicas",
    "Инвентарь",
    "Снаряжение",
    "Умения",
    "Дом",
    "Сборки",
  ]);
  const EXPECTED_LABELS = new Set([
    ...SIDEBAR_LABELS.zh,
    ...SIDEBAR_LABELS.en,
    ...OTHER_LOCALE_LABELS,
  ]);
  const SIDEBAR_ACTIVATION_EVENT = "mwi:sidebar-plugin-activated";
  const SIDEBAR_ANCHOR_SELECTOR =
    '[class*="CharacterManagement_"], [class*="tabPanelsContainer"], [role="tablist"], .MuiTabs-flexContainer, [class*="TabsComponent_"]';

  function createActivationCoordinator(options = {}) {
    const eventTarget = options.eventTarget;
    const CustomEventConstructor = options.CustomEvent;
    const owner = String(options.owner || "").trim();
    const onDeactivate =
      typeof options.onDeactivate === "function"
        ? options.onDeactivate
        : () => {};
    let started = false;

    function handleActivation(event) {
      const activeOwner = typeof event?.detail === "string" ? event.detail : "";
      if (activeOwner && activeOwner !== owner) onDeactivate(activeOwner);
    }

    function start() {
      if (started) return true;
      if (!owner || typeof eventTarget?.addEventListener !== "function")
        return false;
      eventTarget.addEventListener(SIDEBAR_ACTIVATION_EVENT, handleActivation);
      started = true;
      return true;
    }

    function announce() {
      if (!started) start();
      if (
        !started ||
        typeof eventTarget?.dispatchEvent !== "function" ||
        typeof CustomEventConstructor !== "function"
      ) {
        return false;
      }
      eventTarget.dispatchEvent(
        new CustomEventConstructor(SIDEBAR_ACTIVATION_EVENT, { detail: owner }),
      );
      return true;
    }

    function destroy() {
      if (!started) return;
      eventTarget.removeEventListener(
        SIDEBAR_ACTIVATION_EVENT,
        handleActivation,
      );
      started = false;
    }

    return Object.freeze({ start, announce, destroy });
  }

  function createDocumentActivationCoordinator(windowRef, owner, onDeactivate) {
    const coordinator = createActivationCoordinator({
      eventTarget: windowRef?.document,
      CustomEvent: windowRef?.CustomEvent,
      owner,
      onDeactivate,
    });
    coordinator.start();
    return coordinator;
  }

  function extractTabText(node) {
    if (!node) return "";
    if (node.childNodes && node.childNodes.length) {
      let text = "";
      for (let i = 0; i < node.childNodes.length; i += 1) {
        const child = node.childNodes[i];
        if (child.nodeType === 3) {
          text += child.nodeValue || "";
        } else if (child.nodeType === 1) {
          const cls = String(child.className || "");
          if (
            /(?:MuiBadge-badge|TabsComponent_badgeGroup|BadgeChip)/i.test(cls)
          )
            continue;
          text += extractTabText(child);
        }
      }
      return text;
    }
    return String(node.textContent ?? node.innerText ?? "");
  }

  function normalizedLabel(element) {
    const raw = extractTabText(element).replace(/\s+/g, " ").trim();
    return raw.replace(/\s*\d+\+?$/, "").trim() || raw;
  }

  function isCharacterManagementTabBar(tabBar) {
    let node = tabBar?.parentElement;
    for (let depth = 0; depth < 12 && node; depth += 1) {
      const cls = String(node.className || "");
      if (
        /tabPanelsContainer/.test(cls) ||
        /^(BODY|HTML|MAIN)$/.test(node.tagName || "")
      )
        return false;
      if (/CharacterManagement_/.test(cls)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function isTabLikeElement(element) {
    return (
      element?.tagName === "BUTTON" ||
      element?.getAttribute?.("role") === "tab" ||
      /MuiTab-root/.test(String(element?.className || ""))
    );
  }

  function sidebarLocale(labels) {
    const counts = { zh: 0, en: 0 };
    for (const label of Array.isArray(labels) ? labels : []) {
      if (SIDEBAR_LABELS.zh.includes(label)) counts.zh += 1;
      else if (SIDEBAR_LABELS.en.includes(label)) counts.en += 1;
    }
    if (counts.zh === counts.en) return null;
    return counts.zh > counts.en ? "zh" : "en";
  }

  function findPanelHost(tabBar) {
    let branch = tabBar;
    for (let depth = 0; depth < 12; depth += 1) {
      const parent = branch?.parentElement;
      if (!parent || /^(BODY|HTML|MAIN)$/.test(parent.tagName || ""))
        return null;
      if (/tabPanelsContainer/.test(String(parent.className))) return null;
      let match = null;
      let count = 0;
      const children = parent.children;
      if (children) {
        for (let i = 0; i < children.length; i += 1) {
          const node = children[i];
          if (
            node !== branch &&
            /tabPanelsContainer/.test(String(node.className))
          ) {
            match = node;
            count += 1;
            if (count > 1) return null;
          }
        }
      }
      if (count === 1) return match;
      branch = parent;
    }
    return null;
  }

  function evaluateSidebarCandidate(candidate, preferredLanguage) {
    const children = candidate?.children;
    const inCharacterManagement = isCharacterManagementTabBar(candidate);
    const minChildren = inCharacterManagement ? 3 : 4;
    if (!children || children.length < minChildren) return null;
    const recognized = [];
    let tabLikeCount = 0;
    let firstTabLike = null;
    for (let i = 0; i < children.length; i += 1) {
      const element = children[i];
      if (isTabLikeElement(element)) {
        tabLikeCount += 1;
        if (!firstTabLike) firstTabLike = element;
      }
      const label = normalizedLabel(element);
      if (EXPECTED_LABELS.has(label)) recognized.push({ element, label });
    }
    if (
      recognized.length < 4 &&
      !(inCharacterManagement && (recognized.length >= 2 || tabLikeCount >= 3))
    ) {
      return null;
    }
    const detectedLanguage = sidebarLocale(recognized.map((tab) => tab.label));
    const prototypeLabels =
      (detectedLanguage || preferredLanguage) === "en"
        ? ["Inventory", "库存", "庫存"]
        : ["库存", "庫存", "Inventory"];
    const prototype =
      recognized.find((tab) => prototypeLabels.includes(tab.label)) ||
      recognized[0];
    const tabPrototype = prototype?.element || firstTabLike || children[0];
    if (!tabPrototype) return null;
    const panelHost = findPanelHost(candidate);
    if (!panelHost) return null;
    const rect =
      typeof candidate.getBoundingClientRect === "function"
        ? candidate.getBoundingClientRect()
        : { width: 0, height: 0 };
    const visible =
      candidate.isConnected !== false && rect.width > 0 && rect.height > 0;
    return {
      tabBar: candidate,
      tabPrototype,
      panelHost,
      detectedLanguage,
      score:
        (visible ? 1000 : 0) +
        (inCharacterManagement ? 100 : 0) +
        recognized.length,
    };
  }

  function findSidebarIntegration(documentRef, preferredLanguage) {
    if (
      !documentRef ||
      (typeof documentRef.querySelectorAll !== "function" &&
        typeof documentRef.getElementsByTagName !== "function")
    ) {
      return null;
    }
    let best = null;
    const seen = new Set();
    const consider = (candidate) => {
      if (!candidate || seen.has(candidate)) return;
      seen.add(candidate);
      const integration = evaluateSidebarCandidate(
        candidate,
        preferredLanguage,
      );
      if (integration && (!best || integration.score > best.score))
        best = integration;
    };

    if (typeof documentRef.querySelectorAll === "function") {
      const anchors = documentRef.querySelectorAll(SIDEBAR_ANCHOR_SELECTOR);
      for (let i = 0; i < anchors.length; i += 1) {
        const anchor = anchors[i];
        consider(anchor);
        if (
          /tabPanelsContainer/.test(String(anchor.className)) &&
          anchor.parentElement
        ) {
          const siblings = anchor.parentElement.children;
          if (siblings) {
            for (let j = 0; j < siblings.length; j += 1) {
              const sibling = siblings[j];
              if (sibling === anchor) continue;
              consider(sibling);
              if (typeof sibling.getElementsByTagName === "function") {
                const subNodes = sibling.getElementsByTagName("*");
                for (let k = 0; k < subNodes.length; k += 1)
                  consider(subNodes[k]);
              }
            }
          }
        } else if (
          (!anchor.children || anchor.children.length < 4) &&
          typeof anchor.getElementsByTagName === "function"
        ) {
          const subNodes = anchor.getElementsByTagName("*");
          for (let k = 0; k < subNodes.length; k += 1) consider(subNodes[k]);
        }
      }
      if (best) return best;
    }

    if (typeof documentRef.getElementsByTagName === "function") {
      const all = documentRef.getElementsByTagName("*");
      for (let i = 0; i < all.length; i += 1) {
        const candidate = all[i];
        if (!candidate?.children || candidate.children.length < 3) continue;
        consider(candidate);
      }
    }
    return best;
  }

  // cloneNode copies our markers into foreign tabs. A foreign identity always
  // wins; this plugin's existing tabs and panel roots have no ID.
  function hasForeignIdentity(node) {
    return Boolean(
      node?.id ||
      node?.dataset?.mwitoolsCharacterTab === "true" ||
      node?.dataset?.mwiCreditTab === "true" ||
      node?.hasAttribute?.("data-mooncake-enhancement-tab-button"),
    );
  }

  function isOwnedTab(node) {
    return node?.dataset?.mwiGitTab === "true" && !hasForeignIdentity(node);
  }

  function isOwnedPanel(node) {
    return Boolean(
      node?.classList?.contains?.("mwi-git-panel") && !hasForeignIdentity(node),
    );
  }

  function suppressStaleMounts(
    found,
    currentTab,
    currentPanel,
    ownsTab = isOwnedTab,
    ownsPanel = isOwnedPanel,
  ) {
    let staleTabWasSelected = false;
    const tabChildren = found?.tabBar?.children;
    if (tabChildren) {
      for (let i = 0; i < tabChildren.length; i += 1) {
        const candidate = tabChildren[i];
        if (candidate === currentTab || !ownsTab(candidate)) continue;
        if (candidate.dataset.mwiGitSuperseded === "true" && candidate.hidden)
          continue;
        staleTabWasSelected ||=
          !candidate.hidden &&
          (candidate.classList?.contains?.("Mui-selected") ||
            candidate.getAttribute?.("aria-selected") === "true");
        candidate.classList?.remove?.("Mui-selected");
        candidate.setAttribute?.("aria-selected", "false");
        candidate.setAttribute?.("aria-hidden", "true");
        candidate.setAttribute?.("tabindex", "-1");
        candidate.dataset.mwiGitSuperseded = "true";
        candidate.hidden = true;
      }
    }
    const panelChildren = found?.panelHost?.children;
    if (panelChildren) {
      for (let i = 0; i < panelChildren.length; i += 1) {
        const candidate = panelChildren[i];
        if (candidate === currentPanel || !ownsPanel(candidate)) continue;
        if (candidate.dataset.mwiGitSuperseded === "true" && candidate.hidden)
          continue;
        candidate.setAttribute?.("aria-hidden", "true");
        candidate.dataset.mwiGitSuperseded = "true";
        candidate.hidden = true;
      }
    }
    return staleTabWasSelected;
  }

  function hasVisibleStaleMounts(
    found,
    currentTab,
    currentPanel,
    ownsTab = isOwnedTab,
    ownsPanel = isOwnedPanel,
  ) {
    const tabChildren = found?.tabBar?.children;
    if (tabChildren) {
      for (let i = 0; i < tabChildren.length; i += 1) {
        const candidate = tabChildren[i];
        if (candidate !== currentTab && ownsTab(candidate) && !candidate.hidden)
          return true;
      }
    }
    const panelChildren = found?.panelHost?.children;
    if (panelChildren) {
      for (let i = 0; i < panelChildren.length; i += 1) {
        const candidate = panelChildren[i];
        if (
          candidate !== currentPanel &&
          ownsPanel(candidate) &&
          !candidate.hidden
        )
          return true;
      }
    }
    return false;
  }

  function createController(options) {
    let panel = options.panel;
    const i18n = options.i18n;
    const ownsTab = options.isOwnedTab || isOwnedTab;
    const ownsPanel = options.isOwnedPanel || isOwnedPanel;
    const tabMarker = options.tabMarker || "mwiGitTab";
    let integration = null;
    let tab = null;
    const hiddenNodes = new Map();
    let observer = null;
    let scheduled = 0;
    let active = false;
    let destroyed = false;
    let started = false;
    let interval = null;
    let observedRoot = null;
    let observedTabBar = null;
    let observedPanelHost = null;
    let observedPanelEl = null;
    const activationCoordinator = createDocumentActivationCoordinator(
      root,
      options.owner || app.config.appId,
      hide,
    );

    function isPrimaryAction(event) {
      return !(
        event.button > 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      );
    }

    function isAvailable(candidate) {
      return (
        candidate?.matches?.('button,[role="tab"]') &&
        !candidate.closest('[hidden],[inert],[aria-hidden="true"]') &&
        !candidate.disabled &&
        candidate.getAttribute("aria-disabled") !== "true" &&
        candidate.getClientRects().length > 0
      );
    }

    // Release native content before another plugin stops a click at document
    // capture or the target. This also handles keyboard-generated clicks.
    function leaveForOtherTab(event) {
      if (!active || !isPrimaryAction(event)) return;
      const target =
        event.target?.nodeType === 1
          ? event.target
          : event.target?.parentElement;
      const children = integration?.tabBar?.children;
      if (!children) return;
      for (let i = 0; i < children.length; i += 1) {
        const node = children[i];
        if (node.contains(target)) {
          if (node !== tab && isAvailable(node)) hide();
          return;
        }
      }
    }

    function isSelected(node) {
      return (
        node?.getAttribute("aria-selected") === "true" ||
        node?.classList.contains("Mui-selected")
      );
    }

    function otherSelected(bar) {
      const children = bar?.children;
      if (!children) return false;
      for (let i = 0; i < children.length; i += 1) {
        const node = children[i];
        if (node !== tab && !node.hidden && isSelected(node)) return true;
      }
      return false;
    }

    function ownsSelection() {
      return (
        tab?.getAttribute("aria-selected") === "true" &&
        tab.classList.contains("Mui-selected")
      );
    }

    function captureSiblings() {
      const siblings = new Set(integration.panelHost.children);
      for (const [node, previous] of hiddenNodes) {
        if (siblings.has(node)) continue;
        restoreDisplay(node, previous);
        hiddenNodes.delete(node);
      }
      for (const node of siblings) {
        if (node === panel.element || hiddenNodes.has(node) || !node.style)
          continue;
        hiddenNodes.set(node, {
          value: node.style.getPropertyValue("display"),
          priority: node.style.getPropertyPriority("display"),
        });
        node.style.setProperty("display", "none", "important");
      }
    }

    function restoreDisplay(node, previous) {
      // Do not overwrite a later visibility decision made by another plugin.
      if (
        node.style.getPropertyValue("display") !== "none" ||
        node.style.getPropertyPriority("display") !== "important"
      )
        return;
      if (previous.value)
        node.style.setProperty("display", previous.value, previous.priority);
      else node.style.removeProperty("display");
    }

    function restoreHiddenNodes() {
      for (const [node, previous] of hiddenNodes)
        restoreDisplay(node, previous);
      hiddenNodes.clear();
    }

    function sync() {
      if (!active) return false;
      if (!ownsSelection() || otherSelected(integration?.tabBar)) {
        hide();
        return false;
      }
      captureSiblings();
      // Keep the same content, scroll and drafts after a delayed visibility write.
      for (const node of [integration.panelHost, panel.element]) {
        if (node.hidden) node.hidden = false;
        if (node.style.getPropertyValue("display") === "none")
          node.style.removeProperty("display");
      }
      return true;
    }

    function hide() {
      active = false;
      panel.hideNative();
      if (tab) {
        tab.classList.remove("Mui-selected");
        tab.setAttribute("aria-selected", "false");
      }
      restoreHiddenNodes();
    }

    function show(resume = false) {
      if (!integration || !tab?.isConnected || !panel.isNativeMounted())
        return false;
      if (active && sync()) return true;
      activationCoordinator.announce();
      hide();
      captureSiblings();
      const nativeTabs = integration.tabBar.children;
      if (nativeTabs) {
        for (let i = 0; i < nativeTabs.length; i += 1) {
          const nativeTab = nativeTabs[i];
          nativeTab.classList.remove("Mui-selected");
          nativeTab.setAttribute("aria-selected", "false");
        }
      }
      tab.classList.add("Mui-selected");
      tab.setAttribute("aria-selected", "true");
      active = true;
      if (resume && panel.resumeNative) panel.resumeNative();
      else panel.openNative();
      sync();
      return true;
    }

    function clearMount() {
      hide();
      tab?.remove();
      tab = null;
      integration = null;
      panel.restoreOverlay();
    }

    function mountedIn(found) {
      return Boolean(
        integration &&
        tab?.isConnected &&
        tab.parentElement === found.tabBar &&
        panel.isNativeMounted() &&
        panel.element.isConnected &&
        panel.element.parentElement === found.panelHost,
      );
    }

    function ensure() {
      if (destroyed) return false;
      if (
        active &&
        (otherSelected(integration?.tabBar) ||
          (tab?.isConnected && !ownsSelection()))
      )
        hide();
      const valid = Boolean(
        integration?.tabBar.isConnected &&
        integration.panelHost.isConnected &&
        integration.tabPrototype.parentElement === integration.tabBar &&
        findPanelHost(integration.tabBar) === integration.panelHost &&
        integration.tabBar.getBoundingClientRect().width > 0,
      );
      const found = valid
        ? integration
        : findSidebarIntegration(root.document, i18n.language);
      if (!found) return false;
      watch(found);
      const staleTabWasSelected = suppressStaleMounts(
        found,
        tab,
        panel.element,
        ownsTab,
        ownsPanel,
      );
      if (mountedIn(found)) {
        if (tab.textContent !== i18n.t("sidebar"))
          tab.textContent = i18n.t("sidebar");
        panel.disableFallback();
        if (staleTabWasSelected && !otherSelected(found.tabBar)) show();
        else if (active) sync();
        return true;
      }
      const resume = active;
      const reopen =
        (resume || staleTabWasSelected) && !otherSelected(found.tabBar);
      if (
        tab?.isConnected &&
        tab.parentElement === found.tabBar &&
        ownsTab(tab)
      ) {
        // MWITools may anchor P/L to Invite, so panel replacement must not move
        // or recreate the tab. Its document listeners retain this exact node.
        hide();
        integration = found;
        tab.textContent = i18n.t("sidebar");
        panel.mountNative(found.panelHost, hide);
        panel.disableFallback();
        if (reopen) show(resume);
        return true;
      }
      clearMount();
      integration = found;
      tab = root.document.createElement("button");
      tab.type = "button";
      tab.className = String(found.tabPrototype.className || "");
      tab.dataset[tabMarker] = "true";
      tab.classList.remove("Mui-selected");
      tab.setAttribute("aria-selected", "false");
      tab.setAttribute("role", "tab");
      tab.tabIndex = 0;
      tab.replaceChildren(root.document.createTextNode(i18n.t("sidebar")));
      const activate = (event) => {
        if (destroyed || !isPrimaryAction(event) || !isAvailable(tab)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        show();
      };
      tab.addEventListener("click", activate, true);
      found.tabBar.append(tab);
      panel.mountNative(found.panelHost, hide);
      suppressStaleMounts(found, tab, panel.element, ownsTab, ownsPanel);
      panel.disableFallback();
      if (reopen) show(resume);
      return true;
    }

    function scheduleEnsure() {
      if (destroyed || scheduled) return;
      scheduled = root.setTimeout(() => {
        scheduled = 0;
        ensure();
      }, 75);
    }

    function isStrictlyInsidePanel(node) {
      return Boolean(
        panel?.element &&
        node &&
        node !== panel.element &&
        panel.element.contains?.(node),
      );
    }

    function relevantMutation(records) {
      if (integration && mountedIn(integration) && records?.length) {
        let allInsidePanel = true;
        for (let i = 0; i < records.length; i += 1) {
          const target = records[i].target;
          const node = target?.nodeType === 1 ? target : target?.parentElement;
          if (!isStrictlyInsidePanel(node)) {
            allInsidePanel = false;
            break;
          }
        }
        if (allInsidePanel) return false;
      }
      if (
        !integration ||
        !mountedIn(integration) ||
        hasVisibleStaleMounts(
          integration,
          tab,
          panel.element,
          ownsTab,
          ownsPanel,
        )
      )
        return true;
      if (!active || !records?.length) return false;
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i].target;
        const node = target?.nodeType === 1 ? target : target?.parentElement;
        if (!node || isStrictlyInsidePanel(node)) continue;
        if (
          node === panel.element ||
          node === integration.panelHost ||
          node === integration.tabBar ||
          node === tab ||
          integration.tabBar.contains(node) ||
          node.contains?.(integration.tabBar)
        ) {
          return true;
        }
      }
      return false;
    }

    let reconciling = false;
    function watch(found) {
      if (!observer || reconciling) return;
      const nextRoot = root.document.documentElement || root.document;
      const nextTabBar = found?.tabBar || null;
      const nextPanelHost = found?.panelHost || null;
      const nextPanelEl = panel?.element || null;
      if (
        observedRoot === nextRoot &&
        observedTabBar === nextTabBar &&
        observedPanelHost === nextPanelHost &&
        observedPanelEl === nextPanelEl
      ) {
        return;
      }
      observedRoot = nextRoot;
      observedTabBar = nextTabBar;
      observedPanelHost = nextPanelHost;
      observedPanelEl = nextPanelEl;
      observer.disconnect();
      // Global child-list observation catches a replaced sidebar; attribute
      // observation stays scoped to tabBar, panelHost, and panel.element (no panel subtree).
      if (nextRoot)
        observer.observe(nextRoot, { childList: true, subtree: true });
      if (nextTabBar) {
        observer.observe(nextTabBar, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["hidden", "style", "class", "aria-selected"],
        });
      }
      if (nextPanelHost) {
        observer.observe(nextPanelHost, {
          childList: true,
          attributes: true,
          attributeFilter: ["hidden", "style", "class"],
        });
      }
      if (nextPanelEl) {
        observer.observe(nextPanelEl, {
          attributes: true,
          attributeFilter: ["hidden", "style", "class"],
        });
      }
    }

    function start() {
      if (destroyed || started) return false;
      started = true;
      activationCoordinator.start();
      root.addEventListener?.("click", leaveForOtherTab, true);
      root.addEventListener?.("pageshow", scheduleEnsure);
      root.addEventListener?.("resize", scheduleEnsure, { passive: true });
      root.document.addEventListener?.("visibilitychange", scheduleEnsure);
      const mounted = ensure();
      if (!mounted) scheduleEnsure();
      if (typeof root.MutationObserver === "function") {
        observer = new root.MutationObserver((records) => {
          if (!relevantMutation(records) || destroyed) return;
          // Reconcile before paint; do not observe the display writes we own.
          observer.disconnect();
          reconciling = true;
          try {
            ensure();
          } finally {
            reconciling = false;
            observedRoot = null;
            observedTabBar = null;
            observedPanelHost = null;
            observedPanelEl = null;
            if (!destroyed) watch(integration);
          }
        });
        watch(integration);
      }
      // Timers can be suspended in background tabs; visibilitychange/pageshow
      // also recover immediately when the browser resumes the page.
      interval = root.setInterval(ensure, 3000);
      return mounted;
    }

    function open() {
      if (ensure()) return show();
      panel.enableFallback();
      panel.open();
      return false;
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      root.clearInterval(interval);
      if (scheduled) root.clearTimeout(scheduled);
      observer?.disconnect();
      observer = null;
      observedRoot = null;
      observedTabBar = null;
      observedPanelHost = null;
      observedPanelEl = null;
      activationCoordinator.destroy();
      root.removeEventListener?.("click", leaveForOtherTab, true);
      root.removeEventListener?.("pageshow", scheduleEnsure);
      root.removeEventListener?.("resize", scheduleEnsure);
      root.document.removeEventListener?.("visibilitychange", scheduleEnsure);
      clearMount();
    }

    function replacePanel(nextPanel) {
      if (destroyed || !nextPanel) return false;
      const reopen =
        active && ownsSelection() && !otherSelected(integration?.tabBar);
      hide();
      panel = nextPanel;
      const mounted = ensure();
      if (mounted && reopen) show();
      return mounted;
    }

    return Object.freeze({ start, ensure, open, hide, replacePanel, destroy });
  }

  app.sidebarIntegration = Object.freeze({
    SIDEBAR_LABELS,
    SIDEBAR_ACTIVATION_EVENT,
    normalizedLabel,
    sidebarLocale,
    findSidebarIntegration,
    hasForeignIdentity,
    isOwnedTab,
    isOwnedPanel,
    suppressStaleMounts,
    hasVisibleStaleMounts,
    createActivationCoordinator,
    createDocumentActivationCoordinator,
    createController,
  });
})(globalThis);

// ---- src/ui/leaderboard-decorations.js ----
(function initLeaderboardDecorations(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const RANK_HEADERS = new Set(["排名", "rank"]);
  const NAME_HEADERS = new Set(["名称", "name"]);
  const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_characterName__"]';
  const GUILD_NAME_SELECTOR = '[class*="LeaderboardPanel_guildName__"], [class*="GuildName_guildName__"]';
  const FILTERED_ROW_CLASS = "mwi-git-leaderboard-row-filtered";
  const FILTER_TOGGLE_CLASS = "mwi-git-leaderboard-filter-toggle";
  const summaryMapsCache = new WeakMap();
  let unviewedOnly = false;
  let legacyCleaned = false;
  const ICON_SIZE_CANDIDATE_SELECTOR = 'img, svg, [aria-hidden="true"]';
  const WORD_CHAR_PATTERN = /[\p{L}\p{N}_]/u;

  function latestByPlayer(events, dateField) {
    const map = new Map();
    for (const event of events || []) {
      const previous = map.get(event.playerKey);
      const currentTime = Date.parse(event[dateField] || event.detectedAt || 0);
      const previousTime = Date.parse(previous?.[dateField] || previous?.detectedAt || 0);
      if (!previous || currentTime >= previousTime) map.set(event.playerKey, event);
    }
    return map;
  }

  function preferNameMatch(candidate, previous, name) {
    if (!previous) return true;
    const priority = (player) => {
      const viewedAt = Date.parse(player.lastViewedAt) || 0;
      const guildAt = Date.parse(player.latestGuild?.observedAt) || 0;
      const knownGuild = ["joined", "none"].includes(player.latestGuild?.state);
      return [
        Number(core.normalizeName(player.currentName) === name),
        Number(Boolean(viewedAt || knownGuild)),
        Math.max(viewedAt, guildAt),
        Number(core.nullableNumber(player.characterId) !== null),
        Date.parse(player.lastSeenAt) || 0
      ];
    };
    const next = priority(candidate);
    const current = priority(previous);
    for (let index = 0; index < next.length; index += 1) {
      if (next[index] !== current[index]) return next[index] > current[index];
    }
    return String(candidate.playerKey) < String(previous.playerKey);
  }

  function summaryMaps(data) {
    const source = data && typeof data === "object" ? data : {};
    const cached = summaryMapsCache.get(source);
    if (cached) return cached;
    const index = core.dataIndex(source);
    const byName = new Map();
    for (const player of source.players || []) {
      // Old name-only records must not shadow confirmed profiles when IndexedDB
      // returns them later. Current names also take precedence over old aliases.
      for (const value of [player.currentName, ...(player.nameAliases || [])]) {
        const name = core.normalizeName(value);
        if (name && preferNameMatch(player, byName.get(name), name)) byName.set(name, player);
      }
    }
    const maps = {
      byName,
      invites: index.invites,
      observations: index.observations,
      observationLists: index.observationLists,
      leaderboardEntries: source.leaderboardEntries || [],
      dataIndex: index
    };
    summaryMapsCache.set(source, maps);
    return maps;
  }

  function normalizedCellText(cell) {
    return String(cell?.textContent ?? cell?.innerText ?? "").trim();
  }

  function isLeaderboardTable(table) {
    const cells = Array.from(table?.tHead?.rows?.[0]?.cells || []);
    if (cells.length < 2) return false;
    const rank = normalizedCellText(cells[0]).toLowerCase();
    const name = normalizedCellText(cells[1]).toLowerCase();
    return RANK_HEADERS.has(rank) && NAME_HEADERS.has(name);
  }

  function leaderboardRows(table) {
    const rows = [];
    for (const body of Array.from(table?.tBodies || [])) {
      for (const row of Array.from(body.rows || [])) {
        if (!row.cells || row.cells.length < 2) continue;
        const cell = row.cells[1];
        // Cached guild tables can render before their protocol context catches up.
        // Only a native character node is positive evidence of a player row.
        if (cell.querySelector?.(GUILD_NAME_SELECTOR)) continue;
        const host = cell.querySelector?.(CHARACTER_NAME_SELECTOR);
        if (!host) continue;
        const dataNameNode = host?.matches?.("[data-name]") ? host : host?.querySelector?.("[data-name]");
        const dataName = String(dataNameNode?.getAttribute?.("data-name") || "").trim();
        const contentName = String(host?.textContent || cell?.textContent || "").trim();
        const name = dataName || contentName || normalizedCellText(cell).split("\n")[0].trim();
        if (name) rows.push({ row, cell: row.cells[1], name });
      }
    }
    return rows;
  }

  function playerForLeaderboardName(name, maps) {
    const normalizedName = core.normalizeName(name);
    const exact = maps.byName.get(normalizedName) || null;
    if (exact || !normalizedName) return exact;

    let offset = 0;
    for (const ch of normalizedName) {
      if (WORD_CHAR_PATTERN.test(ch)) break;
      offset += ch.length;
      if (offset >= normalizedName.length) break;
      const match = maps.byName.get(normalizedName.slice(offset));
      if (match) return match;
    }
    return null;
  }

  function isOwnGuild(player, identity) {
    if (player?.latestGuild?.state !== "joined" || !identity) return false;
    const playerGuildId = core.nullableNumber(player.latestGuild.guildId);
    const ownGuildId = core.nullableNumber(identity.guildId);
    if (playerGuildId !== null && ownGuildId !== null) return playerGuildId === ownGuildId;
    const playerGuildName = core.normalizeName(player.latestGuild.guildName);
    const ownGuildName = core.normalizeName(identity.guildName);
    return Boolean(playerGuildName && ownGuildName && playerGuildName === ownGuildName);
  }

  function guildMarkerState(player, invite, identity, observation, assessment, index = null) {
    if (core.isIronCowPlayer(player, index, observation)) return "ironcow";
    const socialState = core.socialActivityState(player, Date.now(), observation);
    if (socialState) return socialState === "offline" ? "social_offline" : socialState;
    if (isOwnGuild(player, identity)) return "own_guild";
    if (player?.latestGuild?.state === "joined") return "joined";
    if (player?.latestGuild?.state === "none" && ["pending", "sent"].includes(invite?.outcome)) return "inviting";
    if (player?.latestGuild?.state === "none" && core.observationIndicatesOnline(observation)) return "online";
    if (player?.latestGuild?.state === "none" && ["online", "offline", "insufficient"].includes(assessment?.state)) {
      return assessment.state;
    }
    return "unknown";
  }

  function isUnviewedPlayer(player) {
    return !player?.lastViewedAt;
  }

  function unqueriedPlayers(data, identity = null, query = "") {
    const maps = summaryMaps(data);
    // Be conservative about old aliases and name-only records: any matching
    // viewed/not-found/iron identity excludes the name from this recruitment queue.
    const excludedNames = new Set();
    for (const player of data.players || []) {
      if (!player.lastViewedAt && !player.profileNotFoundAt && !maps.observations.has(player.playerKey) &&
        !player.ironCowLeaderboardSeenAt && !core.isIronCowPlayer(player, maps.dataIndex)) continue;
      for (const name of [player.currentName, ...(player.nameAliases || [])]) excludedNames.add(core.normalizeName(name));
    }
    for (const observation of data.profileObservations || []) {
      if (observation.characterName) excludedNames.add(core.normalizeName(observation.characterName));
    }
    // Resolve legacy name-only duplicates exactly as the visible markers do.
    const players = [...new Set((data.players || []).map((player) =>
      maps.byName.get(core.normalizeName(player.currentName)) || player))];
    return core.unqueriedPlayers(players, identity, query).filter((player) => {
      if (excludedNames.has(core.normalizeName(player.currentName)) ||
        !(core.hasStandardLeaderboardEvidence(player, maps.dataIndex) ||
          (player.firstChatSeenAt && core.isDiscoveryChannel(player.firstChatChannel)))) return false;
      const observation = maps.observations.get(player.playerKey);
      if (observation) return false;
      // Every confirmed no-guild assessment has a non-gray marker; its precise
      // activity color does not affect eligibility, so avoid scanning history.
      return guildMarkerState(player, maps.invites.get(player.playerKey), identity,
        observation, { state: "insufficient" }, maps.dataIndex) === "unknown";
    });
  }

  function applyLeaderboardRowFilter(row, unviewed, enabled = unviewedOnly) {
    if (!row?.classList) return;
    if (enabled && !unviewed) {
      if (!row.classList.contains?.(FILTERED_ROW_CLASS)) row.classList.add(FILTERED_ROW_CLASS);
    } else if (!row.classList.contains || row.classList.contains(FILTERED_ROW_CLASS)) {
      row.classList.remove(FILTERED_ROW_CLASS);
    }
  }

  function titleFor(player, observation, invite, identity, i18n, assessment, totalLevel = null, index = null, knownState = null, now = Date.now()) {
    const state = knownState || guildMarkerState(player, invite, identity, observation, assessment, index);
    const directPlaying = player?.latestGuild?.state === "none" && core.observationIndicatesOnline(observation);
    const socialState = core.socialActivityState(player, now, observation);
    const parts = [
      socialState && (state === socialState || state === "social_offline")
        ? `${i18n.t("socialImportSource")} · ${player.socialSnapshot.presence} · ${player.socialSnapshot.activity}`
        : state === "ironcow"
        ? i18n.t("ironCowCharacter")
        : directPlaying
        ? `${i18n.t("noGuild")} · ${i18n.t("playingNow")}`
        : state === "own_guild"
        ? i18n.t("ownGuild")
        : state === "joined"
        ? i18n.t("hasGuild")
        : state === "inviting"
          ? i18n.t(invite?.outcome === "sent" ? "sent" : "inviting")
        : ["online", "offline", "insufficient"].includes(state)
          ? `${i18n.t("noGuild")} · ${i18n.engagementState(state)}`
          : i18n.t("notChecked")
    ];
    if (player?.socialSnapshot && !socialState) parts.push(`${i18n.t("socialImportSource")} · ${player.socialSnapshot.presence} · ${player.socialSnapshot.activity}`);
    if (player?.socialSnapshot) parts.push(`${i18n.t("socialObservedAt")}: ${app.dom.formatDate(player.socialSnapshot.observedAt, i18n.language)}`);
    if (totalLevel !== null && totalLevel !== undefined) {
      parts.push(`${i18n.category("total_level")} ${totalLevel}`);
    }
    if (state === "joined" && player.latestGuild?.guildName) parts.push(player.latestGuild.guildName);
    if (observation?.leaderboard) {
      parts.push([
        i18n.leaderboardType(observation.leaderboard.typeHrid),
        i18n.category(observation.leaderboard.categoryHrid),
        `${i18n.t("rank")} ${observation.leaderboard.rank ?? "—"}`
      ].filter(Boolean).join(" · "));
    }
    if (player?.lastViewedAt) {
      parts.push(`${i18n.t("checkedAt")} ${app.dom.formatDate(player.lastViewedAt, i18n.language)}`);
    }
    if (state === "inviting" && invite?.attemptedAt) {
      parts.push(`${i18n.t("inviteAttempt")} ${app.dom.formatDate(invite.attemptedAt, i18n.language)}`);
    }
    if (!directPlaying && state !== "online" && assessment?.latestEvidence) parts.push(i18n.evidence(assessment.latestEvidence));
    return parts.join("\n");
  }

  function visibleTable(table) {
    if (!table?.isConnected || typeof table.getBoundingClientRect !== "function") return false;
    const rect = table.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function markerSizeForCell(cell) {
    const candidates = Array.from(cell?.querySelectorAll?.(ICON_SIZE_CANDIDATE_SELECTOR) || []);
    for (const node of candidates) {
      if (node.classList?.contains("mwi-git-guild-marker")) continue;
      if (typeof node.getBoundingClientRect !== "function") continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12 || rect.width > 48 || rect.height > 48) continue;
      const ratio = rect.width / rect.height;
      if (ratio >= 0.65 && ratio <= 1.5) return Math.round(Math.max(rect.width, rect.height));
    }
    const computed = typeof root.getComputedStyle === "function" ? root.getComputedStyle(cell) : null;
    const fontSize = Number.parseFloat(computed?.fontSize) || 16;
    const lineHeight = Number.parseFloat(computed?.lineHeight);
    const inferred = Number.isFinite(lineHeight) ? Math.min(lineHeight, fontSize * 1.35) : fontSize * 1.2;
    return Math.round(Math.max(16, Math.min(36, inferred)));
  }

  function markerHostForCell(cell) {
    return cell?.querySelector?.(CHARACTER_NAME_SELECTOR) || cell;
  }

  function setStyleIfChanged(node, name, value) {
    if (node.style?.getPropertyValue?.(name) === value) return;
    node.style?.setProperty?.(name, value);
  }

  function removeLegacyRails() {
    for (const rail of Array.from(root.document.querySelectorAll(".mwi-git-leaderboard-rail"))) {
      rail.parentElement?.classList?.remove("mwi-git-leaderboard-host");
      rail.remove();
    }
  }

  function updateMarkers(rows, maps, identity, i18n, used) {
    const now = Date.now();
    // Phase 1: measure layout and compute marker state before mutating DOM.
    const updates = rows.map(({ row, cell, name }) => {
      const host = markerHostForCell(cell);
      const marker = cell.querySelector?.('.mwi-git-guild-marker[data-location="leaderboard"]') || null;
      const markerSize = `${markerSizeForCell(host)}px`;
      const player = playerForLeaderboardName(name, maps);
      const observation = player ? maps.observations.get(player.playerKey) : null;
      const invite = player ? maps.invites.get(player.playerKey) : null;
      const assessment = player
        ? core.engagementAssessment(
          player,
          maps.observationLists.get(player.playerKey),
          maps.leaderboardEntries,
          now,
          { dataIndex: maps.dataIndex }
        )
        : null;
      const state = guildMarkerState(player, invite, identity, observation, assessment, maps.dataIndex);
      const totalLevel = player ? maps.dataIndex.totalLevels.get(player.playerKey) : null;
      const title = titleFor(player, observation, invite, identity, i18n, assessment, totalLevel, maps.dataIndex, state, now);
      const unviewed = isUnviewedPlayer(player);
      return { row, host, name, marker, markerSize, state, title, unviewed };
    });
    // Phase 2: apply only changed DOM writes.
    for (const item of updates) {
      let marker = item.marker;
      if (!marker) marker = app.dom.element("span", {
        className: "mwi-git-guild-marker",
        attributes: { role: "img", tabindex: "0" }
      });
      if (marker.dataset.location !== "leaderboard") marker.dataset.location = "leaderboard";
      if (marker.dataset.state !== item.state) marker.dataset.state = item.state;
      const unviewedValue = String(item.unviewed);
      if (marker.dataset.unviewed !== unviewedValue) marker.dataset.unviewed = unviewedValue;
      if (marker.dataset.tooltip !== item.title) marker.dataset.tooltip = item.title;
      if (marker.hasAttribute("title")) marker.removeAttribute("title");
      const ariaLabel = `${item.name}: ${item.title.replace(/\n/g, ", ")}`;
      if (marker.getAttribute("aria-label") !== ariaLabel) marker.setAttribute("aria-label", ariaLabel);
      setStyleIfChanged(marker, "--mwi-git-marker-size", item.markerSize);
      if (!item.host.classList?.contains?.("mwi-git-marker-host--leaderboard")) {
        item.host.classList?.add("mwi-git-marker-host--leaderboard");
      }
      if (item.host.firstChild !== marker) item.host.prepend(marker);
      applyLeaderboardRowFilter(item.row, item.unviewed);
      used.add(marker);
    }
  }

  function clearLeaderboardRowFilters() {
    for (const row of Array.from(root.document.querySelectorAll(`.${FILTERED_ROW_CLASS}`))) {
      row.classList?.remove(FILTERED_ROW_CLASS);
    }
  }

  function applyCurrentLeaderboardRowFilters() {
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="leaderboard"]'))) {
      applyLeaderboardRowFilter(marker.closest?.("tr"), marker.dataset.unviewed === "true");
    }
  }

  function updateFilterToggle(toggle, i18n) {
    const label = toggle.querySelector?.(".mwi-git-leaderboard-filter-label");
    const text = i18n.t("showUnviewedOnly");
    if (label && label.textContent !== text) label.textContent = text;
    const pressed = String(unviewedOnly);
    if (toggle.getAttribute?.("aria-pressed") !== pressed) toggle.setAttribute("aria-pressed", pressed);
    if (toggle.title !== text) toggle.title = text;
  }

  function filterToggle(i18n) {
    let toggle = root.document.querySelector(`.${FILTER_TOGGLE_CLASS}`);
    if (!toggle) {
      const track = app.dom.element("span", {
        className: "mwi-git-leaderboard-filter-track",
        attributes: { "aria-hidden": "true" }
      });
      const label = app.dom.element("span", { className: "mwi-git-leaderboard-filter-label" });
      toggle = app.dom.element("button", {
        className: FILTER_TOGGLE_CLASS,
        type: "button",
        attributes: { "aria-pressed": "false" }
      }, [track, label]);
      toggle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        unviewedOnly = !unviewedOnly;
        updateFilterToggle(toggle, i18n);
        applyCurrentLeaderboardRowFilters();
      });
    }
    updateFilterToggle(toggle, i18n);
    return toggle;
  }

  function mountFilterToggle(table, i18n) {
    const tableContainer = table?.parentElement;
    const content = tableContainer?.parentElement;
    const panel = content?.parentElement;
    if (!tableContainer || !content || !panel) return null;

    const panelRect = panel.getBoundingClientRect?.();
    const tableRect = table.getBoundingClientRect?.();
    const sideSpace = panelRect && tableRect ? tableRect.left - panelRect.left : 0;
    const toggle = filterToggle(i18n);
    if (sideSpace >= 220) {
      if (toggle.parentElement && toggle.parentElement !== panel) {
        toggle.parentElement.classList?.remove("mwi-git-leaderboard-filter-host");
      }
      if (!panel.classList?.contains?.("mwi-git-leaderboard-filter-host")) {
        panel.classList?.add("mwi-git-leaderboard-filter-host");
      }
      if (toggle.dataset.placement !== "side") toggle.dataset.placement = "side";
      setStyleIfChanged(toggle, "--mwi-git-filter-top", `${Math.max(0, tableRect.top - panelRect.top)}px`);
      setStyleIfChanged(toggle, "--mwi-git-filter-inline-end", `${Math.max(0, panelRect.right - tableRect.left + 12)}px`);
      if (toggle.parentElement !== panel) panel.append(toggle);
    } else {
      toggle.parentElement?.classList?.remove("mwi-git-leaderboard-filter-host");
      if (toggle.dataset.placement !== "top") toggle.dataset.placement = "top";
      if (toggle.parentElement !== content || toggle.nextSibling !== tableContainer) {
        content.insertBefore(toggle, tableContainer);
      }
    }
    return toggle;
  }

  function removeFilterToggle(reset = false) {
    const toggle = root.document.querySelector(`.${FILTER_TOGGLE_CLASS}`);
    toggle?.parentElement?.classList?.remove("mwi-git-leaderboard-filter-host");
    toggle?.remove();
    clearLeaderboardRowFilters();
    if (reset) unviewedOnly = false;
  }

  function clearMarkers() {
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="leaderboard"]'))) {
      marker.parentElement?.classList?.remove("mwi-git-marker-host--leaderboard");
      marker.remove();
    }
  }

  function shouldDecorateLeaderboard(leaderboard) {
    return Boolean(leaderboard) && leaderboard.pending !== true && core.isPlayerLeaderboard(leaderboard);
  }

  function decorate(data, i18n, identity, enabled = true, leaderboard = null) {
    const maps = summaryMaps(data);
    if (!legacyCleaned) {
      legacyCleaned = true;
      for (const legacy of Array.from(root.document.querySelectorAll(".mwi-git-status"))) legacy.remove();
      removeLegacyRails();
    }
    if (!enabled) {
      clearMarkers();
      removeFilterToggle(true);
      return;
    }
    if (!shouldDecorateLeaderboard(leaderboard)) {
      clearMarkers();
      removeFilterToggle();
      return;
    }
    const used = new Set();
    let mountedFilter = false;
    for (const table of Array.from(root.document.querySelectorAll("table"))) {
      if (!isLeaderboardTable(table) || !visibleTable(table)) continue;
      const rows = leaderboardRows(table);
      if (!rows.length) continue;
      if (!mountedFilter) {
        mountedFilter = Boolean(mountFilterToggle(table, i18n));
      }
      updateMarkers(rows, maps, identity, i18n, used);
    }
    if (!mountedFilter) removeFilterToggle();
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="leaderboard"]'))) {
      if (!used.has(marker)) {
        marker.parentElement?.classList?.remove("mwi-git-marker-host--leaderboard");
        marker.closest?.("tr")?.classList?.remove(FILTERED_ROW_CLASS);
        marker.remove();
      }
    }
  }

  function clear() {
    legacyCleaned = false;
    removeLegacyRails();
    clearMarkers();
    removeFilterToggle(true);
    for (const legacy of Array.from(root.document.querySelectorAll(".mwi-git-status"))) legacy.remove();
  }

  app.leaderboardDecorations = Object.freeze({
    latestByPlayer,
    summaryMaps,
    normalizedCellText,
    isLeaderboardTable,
    leaderboardRows,
    playerForLeaderboardName,
    isOwnGuild,
    guildMarkerState,
    isUnviewedPlayer,
    unqueriedPlayers,
    applyLeaderboardRowFilter,
    titleFor,
    markerSizeForCell,
    markerHostForCell,
    setStyleIfChanged,
    shouldDecorateLeaderboard,
    decorate,
    clear
  });
})(globalThis);

// ---- src/ui/chat-decorations.js ----
(function initChatDecorations(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const CHAT_NAME_SELECTOR = '[class*="ChatMessage_name__"]';
  const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_characterName__"]';
  const CHAT_MESSAGE_SELECTOR = '[class*="ChatMessage_chatMessage__"]';
  const SYSTEM_MESSAGE_SELECTOR = '[class*="ChatMessage_systemMessage__"]';
  const CHAT_TIMESTAMP_SELECTOR = '[class*="ChatMessage_timestamp__"]';
  const FILTERED_MESSAGE_CLASS = "mwi-git-chat-filtered-message";

  function milestoneCharacterName(text) {
    const value = String(text || "").trim();
    const match = value.match(/^(.{1,64}?)\s+达到\s*\d+\s*级\s*[^!！\n]+[!！]$/u)
      || value.match(/^(.{1,64}?)\s+has reached level\s+\d+\s+[^!\n]+!$/u);
    return match ? match[1].trim() : "";
  }

  function communityBuffCharacterName(text) {
    const value = String(text || "").trim();
    const match = value.match(/^(.{1,64}?)\s+添加了\s*\d+\s*分钟的社区增益\s*[:：]\s*[^!！\n]+[!！]$/u)
      || value.match(/^(.{1,64}?)\s+has added\s+\d+\s+minutes of community buff:\s*[^!\n]+!$/u);
    return match ? match[1].trim() : "";
  }

  function chatNameTargets() {
    const targets = Array.from(root.document.querySelectorAll(CHAT_NAME_SELECTOR))
      .map((node) => ({ node, name: null }));
    // Native system messages contain a timestamp and a plain translated span.
    // Do not rewrite React-owned text or parse ordinary player-authored messages.
    for (const message of root.document.querySelectorAll(SYSTEM_MESSAGE_SELECTOR)) {
      for (const node of Array.from(message.children || [])) {
        if (node.tagName !== "SPAN" || node.matches(CHAT_TIMESTAMP_SELECTOR)) continue;
        const text = Array.from(node.childNodes || [])
          .filter((child) => !child.classList?.contains("mwi-git-guild-marker"))
          .map((child) => child.textContent || "").join("");
        const name = milestoneCharacterName(text) || communityBuffCharacterName(text);
        if (name) targets.push({ node, name });
      }
    }
    return targets;
  }

  function timestampForName(nameNode) {
    // The live game wraps the name in several spans/divs. Its timestamp belongs
    // to the message row, not necessarily to the name's immediate parent.
    const message = nameNode?.closest?.(CHAT_MESSAGE_SELECTOR);
    const timestamp = message?.querySelector?.(CHAT_TIMESTAMP_SELECTOR) || nameNode?.previousElementSibling;
    return /^\[\d{1,2}:\d{2}(?::\d{2})?\]$/.test(timestamp?.textContent?.trim() || "") ? timestamp : null;
  }

  function leafTextCandidates(node, includeNumeric = false) {
    const descendants = Array.from(node?.querySelectorAll?.("*") || []);
    const leaves = descendants.filter((child) =>
      !child.classList?.contains("mwi-git-guild-marker") && !(child.children?.length > 0)
    );
    return [node, ...leaves]
      .map((child) => String(child?.textContent ?? child?.innerText ?? "").trim())
      .filter((text) => text && text.length <= 64 && /[\p{L}\p{N}]/u.test(text) && (includeNumeric || !/^\d+$/.test(text)));
  }

  function chatCharacterName(node, maps) {
    const characterNode = node?.querySelector?.(CHARACTER_NAME_SELECTOR);
    const host = characterNode || node;
    const nameNode = host?.matches?.("[data-name]") ? host : host?.querySelector?.("[data-name]");
    const nativeName = String(nameNode?.getAttribute?.("data-name") || "").trim();
    if (nativeName && nativeName.length <= 64) return nativeName;
    const nativeNameNode = host?.querySelector?.('[class*="CharacterName_name__"]');
    const nativeText = String(nativeNameNode?.textContent || "").trim();
    if (nativeText && nativeText.length <= 64) return nativeText;
    const allCandidates = leafTextCandidates(host, true);
    const candidates = allCandidates.filter((candidate) => !/^\d+$/.test(candidate));
    for (const candidate of candidates) {
      const exact = maps.byName.get(core.normalizeName(candidate));
      if (exact) return exact.currentName;
    }
    const numericCandidates = allCandidates.filter((candidate) => /^\d+$/.test(candidate));
    for (const candidate of numericCandidates) {
      const exact = maps.byName.get(core.normalizeName(candidate));
      if (exact) return exact.currentName;
    }
    const fallbackCandidates = candidates.length ? candidates : numericCandidates;
    return fallbackCandidates.sort((left, right) => right.length - left.length)[0] || "";
  }

  function clear() {
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="chat"]'))) {
      marker.remove();
    }
    for (const timestamp of root.document.querySelectorAll(".mwi-git-chat-timestamp")) {
      timestamp.classList.remove("mwi-git-chat-timestamp");
    }
  }

  function filterMessages(targets, maps, enabled = false, resolvedNames = null) {
    const namesByMessage = new Map();
    for (const { node, name } of targets) {
      const message = node.closest?.(CHAT_MESSAGE_SELECTOR);
      if (message && !node.closest?.(".mwi-git-panel")) {
        const resolved = name || resolvedNames?.get(node) || chatCharacterName(node, maps);
        if (resolvedNames && !resolvedNames.has(node)) resolvedNames.set(node, resolved);
        namesByMessage.set(message, resolved);
      }
    }
    // Recompute from the current DOM in chronological order. Separate mounted
    // channel lists must not consume each other's names; no permanent seen set.
    const seenByList = new Map();
    for (const message of root.document.querySelectorAll(CHAT_MESSAGE_SELECTOR)) {
      if (message.closest?.(".mwi-git-panel")) continue;
      let filtered = false;
      if (enabled) {
        const normalizedName = core.normalizeName(namesByMessage.get(message));
        const player = maps.byName.get(normalizedName);
        const key = player?.playerKey || normalizedName;
        const list = message.parentElement;
        if (!seenByList.has(list)) seenByList.set(list, new Set());
        const seen = seenByList.get(list);
        filtered = !normalizedName || !app.leaderboardDecorations.isUnviewedPlayer(player) || seen.has(key);
        if (!filtered) seen.add(key);
      }
      if (filtered) {
        if (!message.classList.contains?.(FILTERED_MESSAGE_CLASS)) message.classList.add(FILTERED_MESSAGE_CLASS);
      } else if (!message.classList.contains || message.classList.contains(FILTERED_MESSAGE_CLASS)) {
        message.classList.remove(FILTERED_MESSAGE_CLASS);
      }
    }
  }

  function clearFilter() {
    for (const message of root.document.querySelectorAll(`.${FILTERED_MESSAGE_CLASS}`)) {
      message.classList.remove(FILTERED_MESSAGE_CLASS);
    }
  }

  function profileTargetFromEvent(event) {
    if (event.type === "keydown" && (event.repeat || !["Enter", " ", "Spacebar"].includes(event.key))) return null;
    const target = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
    if (target?.closest?.(".mwi-git-panel")) return null;
    const marker = target?.closest?.(".mwi-git-guild-marker");
    if (marker) return { name: marker.dataset.playerName, source: marker.dataset.location === "chat" ? "chat" : "unknown" };
    const chat = target?.closest?.(CHAT_NAME_SELECTOR);
    const nativeName = target?.closest?.(CHARACTER_NAME_SELECTOR);
    if (!chat && !nativeName) return null;
    return {
      name: chatCharacterName(chat || nativeName, { byName: new Map() }),
      source: chat ? "chat" : "unknown"
    };
  }

  function decorate(data, i18n, identity, enabled = true, onOpenProfile = null, unqueriedOnly = false) {
    const maps = app.leaderboardDecorations.summaryMaps(data);
    const targets = chatNameTargets();
    const resolvedNames = new Map();
    if (unqueriedOnly) filterMessages(targets, maps, true, resolvedNames);
    else clearFilter();
    if (!enabled) {
      clear();
      return;
    }
    const now = Date.now();
    const used = new Set();
    const timestamps = new Set();
    for (const { node: nameNode, name: systemName } of targets) {
      if (nameNode.closest?.(".mwi-git-panel")) continue;
      const name = systemName || resolvedNames.get(nameNode) || chatCharacterName(nameNode, maps);
      if (!name) continue;
      const timestamp = timestampForName(nameNode);
      if (timestamp) {
        if (!timestamp.classList.contains?.("mwi-git-chat-timestamp")) timestamp.classList.add("mwi-git-chat-timestamp");
        timestamps.add(timestamp);
      }
      const player = maps.byName.get(core.normalizeName(name)) || null;
      const observation = player ? maps.observations.get(player.playerKey) : null;
      const invite = player ? maps.invites.get(player.playerKey) : null;
      const assessment = player
        ? core.engagementAssessment(
          player,
          maps.observationLists.get(player.playerKey),
          maps.leaderboardEntries,
          now,
          { dataIndex: maps.dataIndex }
        )
        : null;
      const state = app.leaderboardDecorations.guildMarkerState(player, invite, identity, observation, assessment, maps.dataIndex);
      let marker = Array.from(nameNode.children || []).find(
        (child) => child.classList?.contains("mwi-git-guild-marker") && child.dataset.location === "chat"
      );
      const totalLevel = player ? maps.dataIndex.totalLevels.get(player.playerKey) : null;
      const title = app.leaderboardDecorations.titleFor(player, observation, invite, identity, i18n, assessment, totalLevel, maps.dataIndex, state, now);
      if (!marker) marker = app.dom.element("span", {
        className: "mwi-git-guild-marker mwi-git-guild-marker--chat",
        attributes: { role: "img", tabindex: "0" }
      });
      if (marker.dataset.location !== "chat") marker.dataset.location = "chat";
      if (marker.dataset.playerName !== name) marker.dataset.playerName = name;
      if (marker.dataset.state !== state) marker.dataset.state = state;
      if (marker.dataset.tooltip !== title) marker.dataset.tooltip = title;
      if (marker.hasAttribute("title")) marker.removeAttribute("title");
      const ariaLabel = `${name}: ${title.replace(/\n/g, ", ")}`;
      if (marker.getAttribute("aria-label") !== ariaLabel) marker.setAttribute("aria-label", ariaLabel);
      // Chat is a column of repeated markers; native badges may have different sizes.
      if (marker.style.getPropertyValue("--mwi-git-marker-size")) marker.style.removeProperty("--mwi-git-marker-size");
      app.profileNavigation?.bindMarker(marker, name, onOpenProfile);
      if (nameNode.firstChild !== marker) nameNode.prepend(marker);
      used.add(marker);
    }
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="chat"]'))) {
      if (!used.has(marker)) marker.remove();
    }
    for (const timestamp of root.document.querySelectorAll(".mwi-git-chat-timestamp")) {
      if (!timestamps.has(timestamp)) timestamp.classList.remove("mwi-git-chat-timestamp");
    }
  }

  app.chatDecorations = Object.freeze({
    CHAT_NAME_SELECTOR,
    CHARACTER_NAME_SELECTOR,
    SYSTEM_MESSAGE_SELECTOR,
    FILTERED_MESSAGE_CLASS,
    milestoneCharacterName,
    communityBuffCharacterName,
    chatNameTargets,
    leafTextCandidates,
    chatCharacterName,
    timestampForName,
    profileTargetFromEvent,
    decorate,
    filterMessages,
    clearFilter,
    clear
  });
})(globalThis);

// ---- src/ui/social-decorations.js ----
(function initSocialDecorations(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_characterName__"]';
  const SOCIAL_HEADER = /^(?:朋友|friends?|已屏蔽玩家|blocked players?)\s*(?:\(\s*\d+\s*\/\s*\d+\s*\))?$/i;

  function normalizedText(node) {
    return String(node?.textContent ?? node?.innerText ?? "").trim();
  }

  function isSocialTable(table) {
    const firstHeader = table?.tHead?.rows?.[0]?.cells?.[0];
    return SOCIAL_HEADER.test(normalizedText(firstHeader));
  }

  function socialRows(table, maps) {
    const rows = [];
    for (const body of Array.from(table?.tBodies || [])) {
      for (const row of Array.from(body.rows || [])) {
        const cell = row.cells?.[0];
        if (!cell) continue;
        const host = cell.querySelector?.(CHARACTER_NAME_SELECTOR) || cell;
        const name = app.chatDecorations.chatCharacterName(host, maps);
        if (name) rows.push({ row, cell, host, name });
      }
    }
    return rows;
  }

  function clear() {
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="social"]'))) {
      marker.parentElement?.classList?.remove("mwi-git-marker-host--social");
      marker.remove();
    }
  }

  function decorate(data, i18n, identity, enabled = true, onOpenProfile = null) {
    if (!enabled) {
      clear();
      return;
    }
    const maps = app.leaderboardDecorations.summaryMaps(data);
    const now = Date.now();
    const updates = [];
    // Phase 1: measure layout and compute marker state before mutating DOM.
    for (const table of Array.from(root.document.querySelectorAll("table"))) {
      if (!isSocialTable(table)) continue;
      for (const { cell, host, name } of socialRows(table, maps)) {
        const player = maps.byName.get(core.normalizeName(name)) || null;
        const observation = player ? maps.observations.get(player.playerKey) : null;
        const invite = player ? maps.invites.get(player.playerKey) : null;
        const assessment = player
          ? core.engagementAssessment(
            player,
            maps.observationLists.get(player.playerKey),
            maps.leaderboardEntries,
            now,
            { dataIndex: maps.dataIndex }
          )
          : null;
        const state = app.leaderboardDecorations.guildMarkerState(player, invite, identity, observation, assessment, maps.dataIndex);
        const totalLevel = player ? maps.dataIndex.totalLevels.get(player.playerKey) : null;
        const title = app.leaderboardDecorations.titleFor(player, observation, invite, identity, i18n, assessment, totalLevel, maps.dataIndex, state, now);
        const marker = cell.querySelector?.('.mwi-git-guild-marker[data-location="social"]') || null;
        const markerSize = `${app.leaderboardDecorations.markerSizeForCell(host)}px`;
        updates.push({ host, name, state, title, marker, markerSize });
      }
    }
    // Phase 2: apply only changed DOM writes.
    const used = new Set();
    for (const item of updates) {
      let marker = item.marker;
      if (!marker) marker = app.dom.element("span", {
        className: "mwi-git-guild-marker mwi-git-guild-marker--social",
        attributes: { role: "img", tabindex: "0" }
      });
      if (marker.dataset.location !== "social") marker.dataset.location = "social";
      if (marker.dataset.playerName !== item.name) marker.dataset.playerName = item.name;
      if (marker.dataset.state !== item.state) marker.dataset.state = item.state;
      if (marker.dataset.tooltip !== item.title) marker.dataset.tooltip = item.title;
      if (marker.hasAttribute("title")) marker.removeAttribute("title");
      const ariaLabel = `${item.name}: ${item.title.replace(/\n/g, ", ")}`;
      if (marker.getAttribute("aria-label") !== ariaLabel) marker.setAttribute("aria-label", ariaLabel);
      app.leaderboardDecorations.setStyleIfChanged(marker, "--mwi-git-marker-size", item.markerSize);
      app.profileNavigation?.bindMarker(marker, item.name, onOpenProfile);
      if (!item.host.classList?.contains?.("mwi-git-marker-host--social")) {
        item.host.classList?.add("mwi-git-marker-host--social");
      }
      if (item.host.firstChild !== marker) item.host.prepend(marker);
      used.add(marker);
    }
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="social"]'))) {
      if (!used.has(marker)) {
        marker.parentElement?.classList?.remove("mwi-git-marker-host--social");
        marker.remove();
      }
    }
  }

  app.socialDecorations = Object.freeze({
    CHARACTER_NAME_SELECTOR,
    SOCIAL_HEADER,
    normalizedText,
    isSocialTable,
    socialRows,
    decorate,
    clear
  });
})(globalThis);

// ---- src/ui/profile-navigation.js ----
(function initProfileNavigation(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_characterName__"]';
  const markerBindings = new WeakMap();
  const boundMarkers = new WeakSet();

  function nodeHasName(node, name) {
    const normalized = app.core.normalizeName(name);
    if (!normalized) return false;
    const fullText = app.core.normalizeName(node?.textContent ?? node?.innerText ?? "");
    if (fullText === normalized) return true;
    if (fullText.endsWith(normalized)) {
      const decoration = fullText.slice(0, -normalized.length);
      if (decoration && !/[\p{L}\p{N}_]/u.test(decoration)) return true;
    }
    const candidates = [
      node?.getAttribute?.("data-name"),
      ...Array.from(node?.querySelectorAll?.("[data-name]") || []).map((child) => child.getAttribute("data-name")),
      ...Array.from(node?.querySelectorAll?.("*") || [])
        .filter((child) => !(child.children?.length > 0))
        .map((child) => child.textContent ?? child.innerText ?? "")
    ];
    return candidates.some((candidate) => app.core.normalizeName(candidate) === normalized);
  }

  function nativeTarget(name) {
    for (const node of Array.from(root.document.querySelectorAll(CHARACTER_NAME_SELECTOR))) {
      if (node.closest?.(".mwi-git-panel") || !nodeHasName(node, name)) continue;
      return node.closest?.('a,button,[role="button"]') || node;
    }
    const normalized = app.core.normalizeName(name);
    for (const marker of Array.from(root.document.querySelectorAll('.mwi-git-guild-marker[data-location="social"]'))) {
      if (app.core.normalizeName(marker.dataset.playerName) !== normalized) continue;
      return marker.closest?.("td") || marker.parentElement;
    }
    return null;
  }

  function open(name, requestProfile = null) {
    const target = nativeTarget(name);
    if (target && typeof target.click === "function") {
      target.click();
      return true;
    }
    return typeof requestProfile === "function" && requestProfile(name) === true;
  }

  function openDirect(name, requestProfile) {
    const playerName = typeof name === "string" ? name.trim() : "";
    if (!playerName || playerName.length > 64 || typeof requestProfile !== "function") return false;
    // Clicking a native name may only open its action menu. A single explicit
    // profile request lets the game's profile_shared handler display the profile.
    return requestProfile(playerName) === true;
  }

  function createSilentQueries(requestProfile) {
    const pending = new Map();
    let sending = null;
    let observer = null;

    function hasReceivedPending() {
      for (const entry of pending.values()) {
        if (entry.received) return true;
      }
      return false;
    }

    function ensureObserver() {
      if (observer) return;
      observer = new root.MutationObserver(sweep);
      observer.observe(root.document.documentElement, { childList: true, subtree: true, characterData: true });
    }

    function forget(name) {
      const entry = pending.get(name);
      if (entry) root.clearTimeout(entry.timer);
      pending.delete(name);
      if (!hasReceivedPending()) { observer?.disconnect(); observer = null; }
    }

    function sweep() {
      if (!hasReceivedPending()) return;
      // Mutation observers run before paint. Use the native close control so
      // React also clears its modal state; never swallow the profile packet.
      for (const modal of root.document.querySelectorAll('[class*="SharableProfile_modalContainer__"]')) {
        const header = modal.querySelector('[class*="SharableProfile_header__"]');
        const close = modal.querySelector('[class*="SharableProfile_closeButton__"]');
        if (!header || typeof close?.click !== "function") continue;
        for (const [name, entry] of pending) {
          if (!entry.received || !nodeHasName(header, name)) continue;
          forget(name);
          close.click();
          break;
        }
      }
    }

    function clear() { for (const name of [...pending.keys()]) forget(name); }

    return {
      query(name) {
        const normalized = app.core.normalizeName(name);
        if (!normalized || pending.has(normalized)) return false;
        pending.set(normalized, { received: false, timer: root.setTimeout(() => forget(normalized), app.config.profileTimeoutMs) });
        sending = normalized;
        try {
          const accepted = openDirect(name, requestProfile);
          if (!accepted) forget(normalized);
          return accepted;
        } catch (error) {
          forget(normalized);
          throw error;
        } finally { sending = null; }
      },
      consume(event) {
        if (event.kind === "identity") { clear(); return; }
        const name = app.core.normalizeName(event.name || event.profile?.name);
        // An explicit native lookup of the same name takes precedence, even
        // while a silent request or its response is still pending.
        if (event.kind === "profile_requested" && sending !== name) forget(name);
        if (event.kind === "profile_received") {
          const entry = pending.get(name);
          if (entry) {
            entry.received = true;
            ensureObserver();
            // Adopted sockets may run the game listener before the bridge.
            Promise.resolve().then(sweep);
          }
        }
        if (event.kind === "request_failed") {
          if (name) forget(name);
          else if (pending.size === 1) forget(pending.keys().next().value);
        }
      },
      destroy: clear
    };
  }

  function bindMarker(marker, name, onOpenProfile) {
    const playerName = typeof name === "string" ? name.trim() : "";
    if (!marker || !playerName || typeof onOpenProfile !== "function") return marker;
    markerBindings.set(marker, { playerName, onOpenProfile });
    if (marker.dataset.playerName !== playerName) marker.dataset.playerName = playerName;
    if (boundMarkers.has(marker)) return marker;
    marker.setAttribute("role", "button");
    marker.setAttribute("tabindex", "0");
    marker.setAttribute("aria-haspopup", "dialog");

    function activate(event) {
      if (event.type === "keydown" && !["Enter", " ", "Spacebar"].includes(event.key)) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (event.type === "keydown" && event.repeat) return;
      app.tooltip?.hide?.(marker);
      const binding = markerBindings.get(event.currentTarget || marker);
      if (binding) binding.onOpenProfile(binding.playerName);
    }

    marker.addEventListener("click", activate);
    marker.addEventListener("keydown", activate);
    boundMarkers.add(marker);
    return marker;
  }

  app.profileNavigation = Object.freeze({ CHARACTER_NAME_SELECTOR, nodeHasName, nativeTarget, open, openDirect, createSilentQueries, bindMarker });
})(globalThis);

// ---- src/ui/guild-roster-decorations.js ----
(function initGuildRosterDecorations(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const MEMBER_HEADER = /^(成员|members?)(?:\s|\(|（|$)/i;
  const INVITED_LABELS = new Set(["已邀请", "invited"]);
  const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_characterName__"]';
  const sortedByNameCache = new WeakMap();

  function sortedByNameEntries(byName) {
    let entries = sortedByNameCache.get(byName);
    if (!entries) {
      entries = Array.from(byName.entries()).sort(([left], [right]) => right.length - left.length);
      sortedByNameCache.set(byName, entries);
    }
    return entries;
  }

  function normalizedText(node) {
    return String(node?.textContent ?? node?.innerText ?? "").trim();
  }

  function isGuildRosterTable(table) {
    const cells = Array.from(table?.tHead?.rows?.[0]?.cells || []);
    return cells.length >= 2 && MEMBER_HEADER.test(normalizedText(cells[0]));
  }

  function isInvitedRow(row) {
    return Array.from(row?.cells || [])
      .slice(1)
      .some((cell) => INVITED_LABELS.has(normalizedText(cell).toLowerCase()));
  }

  function leafTextCandidates(node) {
    const descendants = Array.from(node?.querySelectorAll?.("*") || []);
    const leaves = descendants.filter((child) =>
      !child.classList?.contains("mwi-git-invite-age") && !(child.children?.length > 0)
    );
    return [node, ...leaves]
      .map(normalizedText)
      .filter((text) => text && text.length <= 64 && /[\p{L}\p{N}]/u.test(text) && !/^\d+$/.test(text));
  }

  function playerForCell(cell, maps) {
    const characterNode = cell?.querySelector?.(CHARACTER_NAME_SELECTOR);
    const normalizedCandidates = leafTextCandidates(characterNode || cell).map(core.normalizeName);
    for (const candidate of normalizedCandidates) {
      const player = maps.byName.get(candidate);
      if (player) return player;
    }
    for (const [normalizedName, player] of sortedByNameEntries(maps.byName)) {
      if (normalizedCandidates.some((candidate) => candidate.includes(normalizedName))) return player;
    }
    return null;
  }

  function inviteStartedAt(invite) {
    for (const value of [invite?.attemptedAt, invite?.detectedAt, invite?.confirmedAt]) {
      if (value && Number.isFinite(Date.parse(value))) return value;
    }
    return null;
  }

  function formatElapsedHours(value, now = Date.now()) {
    const startedAt = Date.parse(value || "");
    if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now < startedAt) return "";
    const hours = (now - startedAt) / 3_600_000;
    if (hours < 1) return `${(Math.floor(hours * 10) / 10).toFixed(1)}h`;
    return `${Math.floor(hours)}h`;
  }

  function clear() {
    for (const label of Array.from(root.document.querySelectorAll(".mwi-git-invite-age"))) {
      label.parentElement?.classList?.remove("mwi-git-invite-age-cell");
      label.remove();
    }
  }

  function decorate(data, i18n, now = Date.now()) {
    const maps = app.leaderboardDecorations.summaryMaps(data);
    const used = new Set();
    for (const table of Array.from(root.document.querySelectorAll("table"))) {
      if (!isGuildRosterTable(table)) continue;
      for (const body of Array.from(table.tBodies || [])) {
        for (const row of Array.from(body.rows || [])) {
          if (!row.cells?.length || !isInvitedRow(row)) continue;
          const cell = row.cells[0];
          const player = playerForCell(cell, maps);
          const invite = player ? maps.invites.get(player.playerKey) : null;
          const startedAt = inviteStartedAt(invite);
          const elapsed = formatElapsedHours(startedAt, now);
          if (!elapsed) continue;
          let label = cell.querySelector?.(".mwi-git-invite-age") || null;
          if (!label) label = app.dom.element("time", { className: "mwi-git-invite-age" });
          const title = `${i18n.t("inviteAttempt")} ${app.dom.formatDate(startedAt, i18n.language)}`;
          if (label.textContent !== elapsed) label.textContent = elapsed;
          if (label.dateTime !== startedAt) label.dateTime = startedAt;
          if (label.title !== title) label.title = title;
          if (label.getAttribute?.("aria-label") !== title) label.setAttribute("aria-label", title);
          if (!cell.classList?.contains?.("mwi-git-invite-age-cell")) cell.classList?.add("mwi-git-invite-age-cell");
          if (label.parentElement !== cell) cell.append(label);
          used.add(label);
        }
      }
    }
    for (const label of Array.from(root.document.querySelectorAll(".mwi-git-invite-age"))) {
      if (used.has(label)) continue;
      label.parentElement?.classList?.remove("mwi-git-invite-age-cell");
      label.remove();
    }
  }

  app.guildRosterDecorations = Object.freeze({
    normalizedText,
    isGuildRosterTable,
    isInvitedRow,
    leafTextCandidates,
    playerForCell,
    inviteStartedAt,
    formatElapsedHours,
    decorate,
    clear
  });
})(globalThis);

// ---- src/ui/guild-roster-observer.js ----
(function initGuildRosterObserver(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const ACTIONS = new Set(["milking", "foraging", "woodcutting", "cheesesmithing", "crafting", "tailoring", "cooking", "brewing", "alchemy", "enhancing", "combat"]);
  const PRESENCE = new Map([["在线", "online"], ["online", "online"], ["离线", "offline"], ["offline", "offline"], ["隐藏", "hidden"], ["hidden", "hidden"]]);
  const text = (node) => app.guildRosterDecorations.normalizedText(node);
  const playersByKeyCache = new WeakMap();

  function playersByKey(players) {
    if (!Array.isArray(players)) return new Map();
    let map = playersByKeyCache.get(players);
    if (!map) {
      map = new Map(players.map((entry) => [entry.playerKey, entry]));
      playersByKeyCache.set(players, map);
    }
    return map;
  }

  function uniquePlayersByName(players) {
    const map = new Map();
    for (const player of players || []) {
      const normalized = core.normalizeName(player.currentName);
      if (!normalized) continue;
      map.set(normalized, map.has(normalized) ? null : player);
    }
    return map;
  }

  function visible(node, stopAt = null) {
    if (!node?.isConnected || !node.getClientRects().length) return false;
    for (let current = node; current && current !== stopAt; current = current.parentElement) {
      if (current.hidden || current.getAttribute("aria-hidden") === "true") return false;
      const style = root.getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    }
    return true;
  }

  function activity(cell) {
    const icons = Array.from(cell.querySelectorAll("img, svg use"));
    for (const icon of icons) {
      for (const attribute of ["href", "xlink:href", "src"]) {
        const value = icon.getAttribute(attribute) || "";
        const tokens = value.toLowerCase().split(/[^a-z_]+/);
        const action = tokens.find((token) => ACTIONS.has(token));
        if (action) return { state: "work", actionType: `/action_types/${action}` };
      }
    }
    // An empty cell is an observed blank, not evidence of being offline.
    return { state: icons.length || text(cell) ? "unrecorded" : "none", actionType: null };
  }

  function playerForCell(cell, playersOrMap) {
    const native = cell.querySelector('[class*="CharacterName_characterName__"]') || cell;
    const names = [];
    function visit(node) {
      if (node.nodeType === 3) {
        const value = core.normalizeName(node.textContent);
        if (value) names.push(value);
        return;
      }
      if (node !== native && node.matches?.('svg, img, .mwi-git-invite-age, .mwi-git-guild-marker, [class*="Achievement"], [class*="achievement"]')) return;
      for (const child of node.childNodes || []) visit(child);
    }
    visit(native);
    const named = native.matches?.("[data-name]") ? native : native.querySelector("[data-name]");
    const nativeName = named?.getAttribute("data-name") || native.querySelector('[class*="CharacterName_name__"]')?.textContent;
    const targetName = core.normalizeName(nativeName) || names[0];
    if (!targetName) return null;
    // The native name precedes decorative badge text. Never use substring or
    // historical-alias matching to assign persistent observations.
    if (playersOrMap instanceof Map) return playersOrMap.get(targetName) || null;
    const matches = (playersOrMap || []).filter((player) => core.normalizeName(player.currentName) === targetName);
    return matches.length === 1 ? matches[0] : null;
  }

  function collect(data, observedAt = new Date().toISOString()) {
    const readings = [];
    let byName = null;
    for (const table of root.document.querySelectorAll("table")) {
      if (!app.guildRosterDecorations.isGuildRosterTable(table) || !visible(table)) continue;
      const headers = Array.from(table.tHead.rows[0].cells).map((cell) => text(cell).toLowerCase());
      const activityIndex = headers.findIndex((value) => ["活动", "activity"].includes(value));
      const presenceIndex = headers.findIndex((value) => ["状态", "status"].includes(value));
      if (activityIndex < 0 || presenceIndex < 0) continue;
      byName ||= uniquePlayersByName(data.players);
      for (const body of table.tBodies) {
        for (const row of body.rows) {
          if (!app.guildRosterDecorations.isInvitedRow(row) || !visible(row, table)) continue;
          if (!row.cells[activityIndex] || !row.cells[presenceIndex]) continue;
          const player = playerForCell(row.cells[0], byName);
          if (!player) continue;
          const state = PRESENCE.get(text(row.cells[presenceIndex]).toLowerCase());
          if (!state) continue;
          readings.push({ playerKey: player.playerKey, observedAt, activity: activity(row.cells[activityIndex]), presence: state });
        }
      }
    }
    return readings;
  }

  function signature(reading) {
    return JSON.stringify([reading.activity.state, reading.activity.actionType, reading.presence]);
  }

  function observationFor(reading, data) {
    const player = playersByKey(data.players).get(reading.playerKey);
    if (!player) return null;
    const previous = core.dataIndex(data).observationLists.get(player.playerKey)?.find((event) => event.source === "guild_roster");
    if (previous && signature(reading) === signature({
      activity: { state: previous.activitySnapshot?.state ?? null, actionType: previous.presenceSnapshot?.actionType ?? null },
      presence: previous.presenceSnapshot?.state ?? null
    })) return null;
    return {
      player: { ...player, lastSeenAt: reading.observedAt },
      observation: {
        id: core.uuid(), playerKey: player.playerKey, characterName: player.currentName,
        viewedAt: reading.observedAt, source: "guild_roster", leaderboard: null,
        guildSnapshot: { state: "unknown", guildId: null, guildName: null, guildRole: null, observedAt: reading.observedAt, certainty: "guild_roster" },
        activitySnapshot: { state: reading.activity.state, observedAt: reading.observedAt, certainty: "guild_roster" },
        presenceSnapshot: { state: reading.presence, actionType: reading.activity.actionType },
        progressSnapshot: null
      }
    };
  }

  app.guildRosterObserver = Object.freeze({ collect, activity, playerForCell, signature, observationFor });
})(globalThis);

// ---- src/ui/import-export-dialog.js ----
(function initImportExportDialog(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const dom = app.dom;

  function showImportDialog(preview, i18n) {
    return new Promise((resolve) => {
      const backdrop = dom.element("div", { className: "mwi-git-dialog-backdrop" });
      const dialog = dom.element("section", {
        className: "mwi-git-dialog",
        attributes: { role: "dialog", "aria-modal": "true", "aria-labelledby": "mwi-git-import-title" }
      });
      const title = dom.element("h2", { text: i18n.t("importPreview"), attributes: { id: "mwi-git-import-title" } });
      const grid = dom.element("div", { className: "mwi-git-preview" });
      const fields = [
        [i18n.t("sourceCharacter"), `${preview.source.characterName}（#${preview.source.characterId ?? "?"}）`],
        [i18n.t("sourceSite"), preview.source.hostname],
        [i18n.t("exportedAt"), dom.formatDate(preview.exportedAt, i18n.language)],
        [i18n.t("players"), `${preview.counts.players}（${i18n.duplicateCount(preview.duplicates.players)}）`],
        [i18n.t("observations"), `${preview.counts.profileObservations}（${i18n.duplicateCount(preview.duplicates.profileObservations)}）`],
        [i18n.t("invites"), `${preview.counts.inviteEvents}（${i18n.duplicateCount(preview.duplicates.inviteEvents)}）`]
      ];
      for (const [label, value] of fields) {
        grid.append(dom.element("span", { text: label }), dom.element("strong", { text: value }));
      }
      if (preview.quality) {
        for (const [key, value] of [["duplicateObservations", preview.quality.removedObservations || 0], ["duplicateInvites", preview.quality.removedInvites || 0], ["updatedInvites", preview.quality.updatedInvites || 0], ["identityConflicts", preview.quality.identityConflicts?.length || 0], ["eventConflicts", preview.quality.eventConflicts || 0]]) {
          grid.append(dom.element("span", { text: i18n.t(key) }), dom.element("strong", { text: String(value) }));
        }
      }
      const warning = preview.crossIdentity
        ? dom.element("p", { className: "mwi-git-warning", text: i18n.t("importWarning") })
        : null;
      const select = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("importTitle") } });
      for (const [value, key] of [["merge", "merge"], ["add", "addOnly"], ["replace", "replace"]]) {
        if (preview.importKind === "social" && value === "replace") continue;
        select.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
      }
      const actions = dom.element("div", { className: "mwi-git-dialog-actions" });
      const cancel = dom.element("button", { className: "mwi-git-button", text: i18n.t("cancel"), type: "button" });
      const confirm = dom.element("button", { className: "mwi-git-button", text: i18n.t("confirmImport"), type: "button" });
      function finish(value) {
        backdrop.remove();
        resolve(value);
      }
      cancel.addEventListener("click", () => finish(null));
      confirm.addEventListener("click", () => {
        if (select.value === "replace" && !root.confirm(`${i18n.t("replace")}: ${i18n.t("confirmClear")}`)) return;
        finish(select.value);
      });
      backdrop.addEventListener("click", (event) => {
        if (event.target === backdrop) finish(null);
      });
      backdrop.addEventListener("keydown", (event) => {
        if (event.key === "Escape") finish(null);
      });
      actions.append(cancel, confirm);
      dialog.append(title, grid);
      if (preview.quality?.eventConflicts) dialog.append(dom.element("p", { text: i18n.t("importConflictHelp") }));
      if (warning) dialog.append(warning);
      dialog.append(select, actions);
      backdrop.append(dialog);
      root.document.body.append(backdrop);
      select.focus();
    });
  }

  function showSocialTextDialog(i18n) {
    return new Promise((resolve) => {
      const trigger = root.document.activeElement;
      const backdrop = dom.element("div", { className: "mwi-git-dialog-backdrop" });
      const dialog = dom.element("section", { className: "mwi-git-dialog", attributes: {
        role: "dialog", "aria-modal": "true", "aria-labelledby": "mwi-git-social-title"
      } });
      const title = dom.element("h2", { text: i18n.t("importSocial"), attributes: { id: "mwi-git-social-title" } });
      const help = dom.element("p", { text: i18n.t("socialImportHelp"), attributes: { id: "mwi-git-social-help" } });
      const input = dom.element("textarea", { className: "mwi-git-input", attributes: {
        rows: "10", "aria-label": i18n.t("importSocial"), "aria-describedby": "mwi-git-social-help"
      } });
      input.style.width = "100%";
      input.style.boxSizing = "border-box";
      const status = dom.element("p", { attributes: { role: "alert" } });
      const actions = dom.element("div", { className: "mwi-git-dialog-actions" });
      const cancel = dom.element("button", { className: "mwi-git-button", text: i18n.t("cancel"), type: "button" });
      const confirm = dom.element("button", { className: "mwi-git-button", text: i18n.t("importPreview"), type: "button" });
      function finish(value) {
        backdrop.remove();
        trigger?.focus();
        resolve(value);
      }
      cancel.addEventListener("click", () => finish(null));
      confirm.addEventListener("click", () => {
        try {
          app.importExport.parseSocialText(input.value);
          finish(input.value);
        } catch (error) {
          status.textContent = `${i18n.t("socialImportInvalid")} (${error.message})`;
          input.focus();
        }
      });
      backdrop.addEventListener("click", (event) => { if (event.target === backdrop) finish(null); });
      backdrop.addEventListener("keydown", (event) => {
        if (event.key === "Escape") { event.stopPropagation(); finish(null); }
        if (event.key === "Tab") {
          if (event.shiftKey && root.document.activeElement === input) { event.preventDefault(); confirm.focus(); }
          else if (!event.shiftKey && root.document.activeElement === confirm) { event.preventDefault(); input.focus(); }
        }
      });
      actions.append(cancel, confirm);
      dialog.append(title, help, input, status, actions);
      backdrop.append(dialog);
      root.document.body.append(backdrop);
      input.focus();
    });
  }

  function showMaintenanceDialog(prepared, i18n, apply) {
    return new Promise((resolve) => {
      const trigger = root.document.activeElement;
      const backdrop = dom.element("div", { className: "mwi-git-dialog-backdrop" });
      const dialog = dom.element("section", { className: "mwi-git-dialog", attributes: { role: "dialog", "aria-modal": "true", "aria-labelledby": "mwi-git-maintenance-title" } });
      const title = dom.element("h2", { text: i18n.t("maintenanceTitle"), attributes: { id: "mwi-git-maintenance-title" } });
      const source = dom.element("p", { text: `${prepared.source.characterName} · ${prepared.source.hostname}` });
      const grid = dom.element("div", { className: "mwi-git-preview" });
      const report = prepared.report;
      for (const [key, count] of [["duplicateObservations", report.removedObservations], ["duplicateInvites", report.removedInvites], ["updatedInvites", report.updatedInvites], ["identityConflicts", report.identityConflicts.length], ["eventConflicts", report.eventConflicts]]) {
        grid.append(dom.element("span", { text: i18n.t(key) }), dom.element("strong", { text: String(count) }));
      }
      const status = dom.element("p", { attributes: { role: "status", "aria-live": "polite" } });
      const actions = dom.element("div", { className: "mwi-git-dialog-actions" });
      const cancel = dom.element("button", { className: "mwi-git-button", type: "button", text: i18n.t("cancel") });
      const confirm = dom.element("button", { className: "mwi-git-button", type: "button", text: i18n.t("maintenanceConfirm") });
      const hasChanges = report.removedObservations + report.removedInvites > 0;
      let busy = false;
      confirm.disabled = !hasChanges;
      if (!hasChanges) status.textContent = i18n.t("maintenanceClean");
      function finish(value) {
        if (busy) return;
        backdrop.remove();
        trigger?.focus();
        resolve(value);
      }
      cancel.addEventListener("click", () => finish(null));
      confirm.addEventListener("click", async () => {
        if (busy || !hasChanges) return;
        busy = true;
        confirm.disabled = true;
        cancel.disabled = true;
        dialog.setAttribute("aria-busy", "true");
        status.textContent = i18n.t("maintenanceBusy");
        try {
          const result = await apply(prepared);
          busy = false;
          finish(result);
        } catch (error) {
          busy = false;
          cancel.disabled = false;
          confirm.disabled = error.message === "maintenance_changed";
          dialog.setAttribute("aria-busy", "false");
          status.textContent = i18n.t(error.message === "maintenance_changed" ? "maintenanceChanged" : "maintenanceFailed");
          cancel.focus();
        }
      });
      backdrop.addEventListener("click", (event) => { if (event.target === backdrop) finish(null); });
      backdrop.addEventListener("keydown", (event) => {
        if (event.key === "Escape") { event.stopPropagation(); finish(null); }
        if (event.key === "Tab") {
          const controls = [cancel, confirm].filter((control) => !control.disabled);
          if (!controls.length) { event.preventDefault(); return; }
          const first = controls[0];
          const last = controls.at(-1);
          if (event.shiftKey && root.document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && root.document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      });
      actions.append(cancel, confirm);
      dialog.append(title, source, dom.element("p", { text: i18n.t("maintenanceHelp") }), grid);
      if (report.identityConflicts.length) {
        const conflicts = dom.element("ul", { className: "mwi-git-conflicts" });
        for (const conflict of report.identityConflicts) conflicts.append(dom.element("li", { text: `${conflict.name}: ${conflict.playerKeys.join(" / ")}` }));
        dialog.append(conflicts);
      }
      dialog.append(status, actions);
      backdrop.append(dialog);
      root.document.body.append(backdrop);
      cancel.focus();
    });
  }

  app.importExportDialog = Object.freeze({ showImportDialog, showSocialTextDialog, showMaintenanceDialog });
})(globalThis);

// ---- src/ui/invite-history-view.js ----
(function initHistoryView(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const core = app.core;
  const timelineViews = new WeakMap();
  const listRenderStates = new WeakMap();
  const listSelectHandlers = new WeakMap();
  const delegatedListContainers = new WeakSet();
  const TIMELINE_PAGE_SIZE = 100;
  const dom = app.dom;

  function latestInviteMap(invites) {
    const result = new Map();
    for (const event of invites || []) {
      const previous = result.get(event.playerKey);
      const currentTime = Date.parse(event.attemptedAt || event.detectedAt || 0);
      const previousTime = Date.parse(previous?.attemptedAt || previous?.detectedAt || 0);
      if (!previous || currentTime >= previousTime) result.set(event.playerKey, event);
    }
    return result;
  }

  function latestObservationMap(observations) {
    const result = new Map();
    for (const event of observations || []) {
      const previous = result.get(event.playerKey);
      if (!previous || Date.parse(event.viewedAt || 0) >= Date.parse(previous.viewedAt || 0)) {
        result.set(event.playerKey, event);
      }
    }
    return result;
  }

  function guildLabel(player, i18n) {
    if (player.latestGuild?.state === "joined") {
      return [player.latestGuild.guildName, i18n.guildRole(player.latestGuild.guildRole)].filter(Boolean).join(" · ") || i18n.t("hasGuild");
    }
    if (player.latestGuild?.state === "none") {
      return i18n.t("guildNone");
    }
    return i18n.t("guildUnknown");
  }

  function virtualWindow(total, scrollTop, viewportHeight, rowHeight = 49, overscan = 8) {
    const safeTotal = Math.max(0, Number(total) || 0);
    const safeRowHeight = Math.max(1, Number(rowHeight) || 49);
    const safeOverscan = Math.max(0, Number(overscan) || 0);
    const firstVisible = Math.max(0, Math.floor((Number(scrollTop) || 0) / safeRowHeight));
    const visibleCount = Math.max(1, Math.ceil((Number(viewportHeight) || safeRowHeight) / safeRowHeight));
    const start = Math.max(0, firstVisible - safeOverscan);
    const end = Math.min(safeTotal, firstVisible + visibleCount + safeOverscan);
    return { start, end, top: start * safeRowHeight, bottom: Math.max(0, (safeTotal - end) * safeRowHeight) };
  }

  function spacer(height) {
    const node = dom.element("div", { className: "mwi-git-player-spacer", attributes: { "aria-hidden": "true" } });
    node.style.height = `${Math.max(0, height)}px`;
    return node;
  }

  function playStatusLabel(player, observation, assessment, i18n) {
    if (player?.latestGuild?.state === "none" && core.observationIndicatesOnline(observation)) {
      return i18n.t("playingNow");
    }
    return i18n.engagementState(assessment.state);
  }

  function totalLevelLabel(player, index, i18n) {
    const level = index.totalLevels.get(player.playerKey);
    const recorded = Number.isFinite(level);
    const observation = recorded ? index.observationLists.get(player.playerKey)?.find((event) =>
      core.nullableNumber(event.progressSnapshot?.metrics?.totalLevel) !== null
    ) : null;
    const social = player.socialSnapshot;
    const useSocial = Boolean(social && (!observation || Date.parse(social.observedAt) >= Date.parse(observation.viewedAt)));
    return dom.element("span", {
      className: "mwi-git-total-level",
      text: `${i18n.category("total_level")} ${recorded ? level : "—"}`,
      title: !recorded
        ? i18n.t("activityUnrecorded")
        : useSocial
          ? `${i18n.t("socialImportSource")} · ${dom.formatDate(social.observedAt, i18n.language)}`
          : `${i18n.t("viewed")} · ${dom.formatDate(observation?.viewedAt, i18n.language)}`
    });
  }

  function optionsSignature(options) {
    if (!options) return "";
    return [
      options.followup || "all",
      options.growthDays || "all",
      options.guildDays || "all",
      options.skill || "all",
      options.minSkillLevel || "",
      options.maxRank || "",
      options.rankType || "all",
      options.category || "all"
    ].join("|");
  }

  function ensureListClickDelegation(container) {
    if (delegatedListContainers.has(container)) return;
    delegatedListContainers.add(container);
    container.addEventListener("click", (event) => {
      const button = event.target?.closest?.(".mwi-git-player");
      if (!button || !container.contains?.(button)) return;
      const key = button.dataset?.playerKey;
      if (key) listSelectHandlers.get(container)?.(key);
    });
  }

  function renderPlayerList(container, data, options, selectedKey, i18n, onSelect, view = {}) {
    const index = view.dataIndex || core.dataIndex(data);
    const invites = index.invites;
    const observations = index.observations;
    const players = view.players || core.filterPlayers(
      data.players,
      options,
      data.inviteEvents,
      data.profileObservations,
      data.leaderboardEntries,
      index
    );
    const identity = view.identity || null;
    const optKey = optionsSignature(options);
    listSelectHandlers.set(container, onSelect);
    const useDelegation = typeof root.Element === "function" && container instanceof root.Element;
    if (useDelegation) ensureListClickDelegation(container);
    if (!players.length) {
      listRenderStates.delete(container);
      dom.clear(container);
      container.append(dom.element("div", { className: "mwi-git-empty", text: i18n.t(data.players.length ? "clearFilterHint" : "emptyPlayers") }));
      return players;
    }
    const start = Math.max(0, Math.min(players.length, Number(view.start) || 0));
    const end = Math.max(start, Math.min(players.length, Number.isFinite(view.end) ? Number(view.end) : players.length));
    const rowHeight = Math.max(1, Number(view.rowHeight) || 49);
    const previous = listRenderStates.get(container);
    if (
      previous &&
      container.children?.length > 0 &&
      previous.players === players &&
      previous.start === start &&
      previous.end === end &&
      previous.data === data &&
      previous.identity === identity &&
      previous.language === i18n?.language &&
      previous.optKey === optKey
    ) {
      if (previous.selectedKey !== selectedKey) {
        for (const child of Array.from(container.children)) {
          const key = child.dataset?.playerKey;
          if (!key) continue;
          if (key === previous.selectedKey) child.setAttribute("aria-selected", "false");
          else if (key === selectedKey) child.setAttribute("aria-selected", "true");
        }
        previous.selectedKey = selectedKey;
      }
      return players;
    }
    dom.clear(container);
    const now = Date.now();
    if (start > 0) container.append(spacer(start * rowHeight));
    for (const player of players.slice(start, end)) {
      const invite = invites.get(player.playerKey);
      const observation = observations.get(player.playerKey);
      const activityState = core.activityStateForObservation(observation);
      const status = core.playerStatus(player, invite);
      const assessment = core.engagementAssessment(
        player,
        index.observationLists.get(player.playerKey),
        data.leaderboardEntries,
        now,
        { dataIndex: index }
      );
      const indicatorState = app.leaderboardDecorations?.guildMarkerState
        ? app.leaderboardDecorations.guildMarkerState(player, invite, identity, observation, assessment, index)
        : status;
      const button = dom.element("button", {
        className: "mwi-git-player",
        type: "button",
        attributes: {
          "aria-selected": String(player.playerKey === selectedKey),
          "data-status": status,
          "data-state": indicatorState,
          "data-activity-state": activityState,
          "data-engagement-state": assessment.state,
          "data-profile-online": String(core.observationIndicatesOnline(observation))
        }
      });
      button.dataset.playerKey = player.playerKey;
      const dot = dom.element("span", { className: "mwi-git-player-dot", attributes: { "aria-hidden": "true" } });
      dot.dataset.state = indicatorState;
      const copy = dom.element("span", { className: "mwi-git-player-copy" });
      const headline = dom.element("span", { className: "mwi-git-player-headline" });
      headline.append(
        dom.element("span", { className: "mwi-git-player-name", text: player.currentName, title: player.currentName }),
        totalLevelLabel(player, index, i18n)
      );
      let metadata = player.latestGuild?.state === "none"
        ? `${guildLabel(player, i18n)} · ${playStatusLabel(player, observation, assessment, i18n)}`
        : guildLabel(player, i18n);
      if (player.socialSnapshot) metadata += ` · ${player.socialSnapshot.presence} · ${player.socialSnapshot.activity}`;
      const match = core.recruitmentMatch(player, options, index, now);
      if (match.matches && match.reasons.length) metadata = match.reasons.map((reason) => matchReason(reason, i18n)).join(" · ");
      if (indicatorState === "ironcow") metadata = `${i18n.t("ironCowCharacter")} · ${metadata}`;
      copy.append(headline, dom.element("span", {
        className: "mwi-git-player-meta",
        text: metadata,
        title: metadata
      }));
      button.append(dot, copy);
      if (!useDelegation) button.addEventListener("click", () => listSelectHandlers.get(container)?.(player.playerKey));
      container.append(button);
    }
    if (end < players.length) container.append(spacer((players.length - end) * rowHeight));
    listRenderStates.set(container, { players, start, end, selectedKey, data, identity, language: i18n?.language, optKey });
    return players;
  }

  function observationDetail(event, i18n) {
    const details = [];
    if (event.source === "guild_roster") {
      const action = event.presenceSnapshot?.actionType?.split("/").pop();
      const actionLabel = action === "combat" ? i18n.t("rosterCombat") : i18n.category(action);
      const activity = action ? actionLabel : i18n.t(event.activitySnapshot?.state === "none" ? "rosterActivityBlank" : "activityUnrecorded");
      return `${i18n.t("rosterActivity")}：${activity} · ${i18n.t("rosterPresence")}：${i18n.t(`presence_${event.presenceSnapshot?.state || "unknown"}`)}`;
    }
    if (event.leaderboard) {
      details.push([i18n.leaderboardType(event.leaderboard.typeHrid), i18n.category(event.leaderboard.categoryHrid)].filter(Boolean).join(" · "));
      details.push(`${i18n.t("rank")} ${event.leaderboard.rank ?? "—"}`);
    }
    const guild = event.guildSnapshot;
    details.push(guild?.state === "joined"
      ? [guild.guildName, i18n.guildRole(guild.guildRole)].filter(Boolean).join(" · ") || i18n.t("hasGuild")
      : i18n.t(guild?.state === "none" ? "guildNone" : "guildUnknown"));
    const totalLevel = core.nullableNumber(event.progressSnapshot?.metrics?.totalLevel);
    if (totalLevel !== null) details.push(`${i18n.category("total_level")} ${totalLevel}`);
    details.push(event.source === "chat" ? i18n.t("presence_online") : i18n.activityState(core.activityStateForObservation(event)));
    return details.filter(Boolean).join(" · ");
  }

  function matchReason(reason, i18n) {
    if (reason.kind === "followup") return i18n.t(`followup_${reason.state}`);
    const at = dom.formatDate(reason.at, i18n.language);
    if (reason.kind === "growth") return `${i18n.category(reason.category)} · ${i18n.t("growthRecorded")} +${Math.round(reason.delta).toLocaleString()} (${dom.formatDate(reason.from, i18n.language)} → ${at})`;
    if (reason.kind === "guild") return `${i18n.t("guildStatus")} · ${at}`;
    if (reason.kind === "skill") return `${i18n.category(reason.category)} ${reason.level} · ${at}`;
    return `${i18n.leaderboardType(reason.type)} · ${i18n.category(reason.category)} · ${i18n.t("rank")} ${reason.rank} · ${at}`;
  }

  function renderTimeline(container, player, data, i18n, onDelete, onOpenProfile, existingIndex = null, options = {}) {
    dom.clear(container);
    if (!player) {
      timelineViews.delete(container);
      container.append(dom.element("div", { className: "mwi-git-empty", text: i18n.t("emptyTimeline") }));
      return;
    }
    const head = dom.element("div", { className: "mwi-git-detail-head" });
    const title = dom.element("div", { className: "mwi-git-detail-summary" });
    const index = existingIndex || core.dataIndex(data);
    const assessment = core.engagementAssessment(
      player,
      index.observationLists.get(player.playerKey),
      data.leaderboardEntries,
      Date.now(),
      { dataIndex: index }
    );
    const heading = dom.element("h3");
    const profileLink = dom.element("button", {
      className: "mwi-git-profile-link",
      text: player.currentName,
      title: player.currentName,
      type: "button",
      attributes: { "aria-label": `${i18n.t("openProfile")}: ${player.currentName}` }
    });
    profileLink.addEventListener("click", () => onOpenProfile?.(player.currentName));
    heading.append(profileLink, totalLevelLabel(player, index, i18n));
    title.append(
      heading,
      dom.element("div", {
        className: "mwi-git-detail-guild",
        text: player.latestGuild?.state === "none"
          ? `${guildLabel(player, i18n)} · ${playStatusLabel(player, index.observations.get(player.playerKey), assessment, i18n)}`
          : guildLabel(player, i18n)
      })
    );
    title.append(dom.element("div", {
      className: "mwi-git-detail-checked",
      text: `${i18n.t("checkedAt")} ${dom.formatDate(player.latestGuild?.observedAt, i18n.language)}`
    }));
    if (player.socialSnapshot) {
      const social = player.socialSnapshot;
      title.append(dom.element("div", {
        className: "mwi-git-detail-checked",
        text: `${i18n.t("socialImportSource")} · ${social.presence} · ${social.activity} · ${dom.formatDate(social.observedAt, i18n.language)}`
      }));
    }
    const followup = (core.recruitmentFor ? core.recruitmentFor(player, index) : index.recruitment?.get(player.playerKey))?.followup;
    if (followup && followup.state !== "never_invited") {
      title.append(dom.element("div", { className: "mwi-git-detail-followup", text: `${i18n.t("followupLabel")} · ${i18n.t(`followup_${followup.state}`)}${followup.at ? ` · ${dom.formatDate(followup.at, i18n.language)}` : ""}` }));
      if (followup.firstObservedAt) title.append(dom.element("div", { className: "mwi-git-detail-checked", text: `${i18n.t("firstObservedMember")} · ${dom.formatDate(followup.firstObservedAt, i18n.language)}` }));
    }
    const match = core.recruitmentMatch(player, options, index);
    if (match.matches && match.reasons.length) {
      const evidence = dom.element("ul", { className: "mwi-git-match-reasons", attributes: { "aria-label": i18n.t("matchReasons") } });
      for (const reason of match.reasons) evidence.append(dom.element("li", { text: matchReason(reason, i18n) }));
      title.append(dom.element("div", { className: "mwi-git-detail-checked", text: i18n.t("matchReasons") }), evidence);
    }
    const remove = dom.element("button", {
      className: "mwi-git-button mwi-git-button--danger",
      text: i18n.t("deletePlayer"),
      type: "button"
    });
    remove.addEventListener("click", onDelete);
    head.append(title, remove);
    const profileEvents = [...(index.observationLists.get(player.playerKey) || [])]
      .sort((a, b) => Date.parse(a.viewedAt || 0) - Date.parse(b.viewedAt || 0));
    let previousProfile = null;
    const observationsWithEvidence = profileEvents.map((event) => {
      const result = {
        ...event,
        previousObservation: event.source === "guild_roster" ? null : previousProfile,
        timelineType: "observation",
        timelineAt: event.viewedAt
      };
      if (event.source !== "guild_roster") previousProfile = event;
      return result;
    });
    const events = [
      ...observationsWithEvidence,
      ...(index.inviteLists.get(player.playerKey) || [])
        .map((event) => ({ ...event, timelineType: "invite", timelineAt: event.attemptedAt || event.detectedAt })),
      ...(index.leaderboardEntryLists.get(player.playerKey) || [])
        .map((event) => ({ ...event, timelineType: "leaderboard", timelineAt: event.capturedAt }))
    ].sort((a, b) => Date.parse(b.timelineAt || 0) - Date.parse(a.timelineAt || 0));
    const list = dom.element("ol", { className: "mwi-git-timeline" });
    const previousView = timelineViews.get(container);
    const view = previousView?.playerKey === player.playerKey
      ? previousView
      : { playerKey: player.playerKey, limit: TIMELINE_PAGE_SIZE };
    timelineViews.set(container, view);
    let rendered = 0;
    const showProfileEvidence = Boolean(i18n.evidence?.({ source: "profile", kind: "metric", key: "totalExperience", delta: 1 }));
    function appendEvent(event) {
      const invite = event.timelineType === "invite";
      const leaderboard = event.timelineType === "leaderboard";
      const item = dom.element("li", {
        className: `mwi-git-event${invite ? " mwi-git-event--invite" : ""}`,
        attributes: invite ? { "data-outcome": event.outcome } : {}
      });
      const eventTitle = dom.element("div", { className: "mwi-git-event-title" });
      eventTitle.append(
        dom.element("span", { text: invite ? i18n.t("inviteAttempt") : leaderboard ? i18n.t("leaderboardCaptured") : i18n.t(event.source === "guild_roster" ? "rosterObserved" : "viewed") }),
        dom.element("time", { className: "mwi-git-event-time", text: dom.formatDate(event.timelineAt, i18n.language) })
      );
      let detail;
      if (invite) {
        detail = `${i18n.t("outcome")}：${i18n.t(event.outcome)} · ${i18n.t(`followup_${core.inviteFollowup(player, profileEvents, event).state}`)}`;
      } else if (leaderboard) {
        detail = [
          i18n.leaderboardType(event.typeHrid),
          i18n.category(event.categoryHrid),
          `${i18n.t("rank")} ${event.rank ?? "—"}`,
          event.value1 ?? "—"
        ].filter((value) => value !== "").join(" · ");
      } else {
        const changeEvidence = showProfileEvidence && event.previousObservation
          ? core.profileEvidenceBetween(event.previousObservation, event).evidence
          : [];
        detail = [observationDetail(event, i18n), changeEvidence.length ? i18n.evidence(changeEvidence[0]) : ""].filter(Boolean).join(" · ");
      }
      item.append(eventTitle, dom.element("div", { className: "mwi-git-event-detail", text: detail }));
      list.append(item);
    }
    if (!events.length) list.append(dom.element("li", { className: "mwi-git-empty", text: i18n.t("emptyTimeline") }));
    container.append(head, list);
    const more = dom.element("button", {
      className: "mwi-git-button", text: i18n.t("loadMoreHistory"), type: "button"
    });
    const progress = dom.element("span", { attributes: { role: "status", "aria-live": "polite" } });
    function appendPage() {
      const end = Math.min(events.length, view.limit);
      while (rendered < end) appendEvent(events[rendered++]);
      more.disabled = rendered >= events.length;
      more.textContent = i18n.t(more.disabled ? "allHistoryLoaded" : "loadMoreHistory");
      progress.textContent = `${i18n.t("historyShown")} ${rendered} / ${events.length}`;
    }
    more.addEventListener("click", () => {
      view.limit += TIMELINE_PAGE_SIZE;
      appendPage();
    });
    appendPage();
    if (events.length > TIMELINE_PAGE_SIZE) {
      container.append(dom.element("div", { className: "mwi-git-timeline-pagination" }, [more, progress]));
    }
  }

  app.historyView = Object.freeze({ latestInviteMap, latestObservationMap, guildLabel, playStatusLabel, virtualWindow, renderPlayerList, renderTimeline });
})(globalThis);

// ---- src/ui/version-status.js ----
(function initVersionStatus(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});

  function create(i18n, checkUpdate) {
    const dom = app.dom;
    const current = dom.element("span", { className: "mwi-git-version", text: `${i18n.t("currentVersion")} v${app.config.version}` });
    const status = dom.element("span", { attributes: { role: "status", "aria-live": "polite" } });
    const retry = dom.element("button", {
      className: "mwi-git-version-check", text: i18n.t("checkUpdate"), type: "button"
    });
    const install = dom.element("a", {
      className: "mwi-git-update-link", text: i18n.t("updateNow"),
      attributes: { target: "_blank", rel: "noopener noreferrer", hidden: "" }
    });
    const element = dom.element("div", { className: "mwi-git-version-status" }, [current, status, retry, install]);
    status.textContent = `${i18n.t("latestVersion")}：${i18n.t("updateUnchecked")}`;
    let pending = null;
    let destroyed = false;

    function check(force = false) {
      if (destroyed) return Promise.resolve();
      if (pending) return pending;
      retry.disabled = true;
      install.hidden = true;
      install.removeAttribute("href");
      status.textContent = `${i18n.t("latestVersion")}：${i18n.t("updateChecking")}`;
      pending = Promise.resolve().then(() => checkUpdate(force)).then((release) => {
        if (destroyed) return;
        const comparison = app.releaseInfo.compareVersions(app.config.version, release.version);
        status.textContent = `${i18n.t("latestVersion")} v${release.version} · ${i18n.t(comparison < 0 ? "updateAvailable" : comparison > 0 ? "updateAhead" : "updateLatest")}`;
        if (comparison < 0) {
          install.setAttribute("href", release.installUrl);
          install.hidden = false;
        }
        retry.textContent = i18n.t("checkUpdate");
      }).catch(() => {
        if (destroyed) return;
        status.textContent = `${i18n.t("latestVersion")}：${i18n.t("updateFailed")}`;
        retry.textContent = i18n.t("retryUpdate");
      }).finally(() => {
        pending = null;
        if (!destroyed) retry.disabled = false;
      });
      return pending;
    }
    retry.addEventListener("click", () => check(true));
    return { element, check, destroy() { destroyed = true; } };
  }

  app.versionStatus = Object.freeze({ create });
})(globalThis);

// ---- src/ui/unqueried-view.js ----
(function initUnqueriedView(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const dom = app.dom;
  const PAGE_SIZE = 50;

  function sourceLabel(player, i18n) {
    const board = player.lastLeaderboardSource;
    const leaderboard = [i18n.t("unqueriedLeaderboard"),
      board?.typeHrid && i18n.leaderboardType(String(board.typeHrid).split("/").pop()),
      board?.categoryHrid && i18n.category(board.categoryHrid)].filter(Boolean).join(" · ");
    const chat = [i18n.t("unqueriedChat"), player.firstChatChannel &&
      (i18n.chatChannel?.(player.firstChatChannel) || player.firstChatChannel.split("/").pop())].filter(Boolean).join(" · ");
    return [player.systemAnnouncementSeenAt && i18n.t("unqueriedSystemAnnouncement"),
      player.lastLeaderboardSeenAt && leaderboard, player.firstChatSeenAt && chat]
      .filter(Boolean).join("；") || i18n.t("unqueriedExisting");
  }

  function create(controller, i18n, initial = {}, onProfileLoaded = () => {}) {
    let data = { players: [] };
    let identity = null;
    let page = 0;
    const pending = new Map();
    const element = dom.element("section", { className: "mwi-git-unqueried", attributes: { "aria-label": i18n.t("unqueriedPage") } });
    const heading = dom.element("h3", { className: "mwi-git-unqueried-heading", text: i18n.t("unqueriedPage") });
    const help = dom.element("p", { className: "mwi-git-unqueried-help", text: i18n.t("unqueriedHelp") });
    const search = dom.element("input", { className: "mwi-git-input", type: "search", attributes: {
      "aria-label": i18n.t("unqueriedSearch"), placeholder: i18n.t("unqueriedSearch")
    } });
    search.value = initial.query || "";
    const status = dom.element("p", { className: "mwi-git-unqueried-status", attributes: { role: "status" } });
    const list = dom.element("div", { className: "mwi-git-unqueried-list" });
    const pagination = dom.element("div", { className: "mwi-git-unqueried-pagination" });
    const previous = dom.element("button", { className: "mwi-git-button", type: "button", text: i18n.t("unqueriedPrevious") });
    const next = dom.element("button", { className: "mwi-git-button", type: "button", text: i18n.t("unqueriedNext") });
    const count = dom.element("span");
    pagination.append(previous, count, next);
    const rules = dom.element("details", { className: "mwi-git-unqueried-rules" });
    rules.append(dom.element("summary", { text: i18n.t("unqueriedRules") }), help);
    element.append(heading, search, status, list, pagination, rules);

    function render() {
      const allRows = app.leaderboardDecorations.unqueriedPlayers(data, identity);
      const total = allRows.length;
      const needle = app.core.normalizeName(search.value);
      const rows = needle ? allRows.filter((player) => player.normalizedName.includes(needle)) : allRows;
      page = Math.min(page, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1));
      const focusedName = root.document.activeElement?.dataset?.queryPlayer;
      const oldButtons = Array.from(list.querySelectorAll?.("button") || []);
      const oldIndex = oldButtons.findIndex((button) => button.dataset.queryPlayer === focusedName);
      const buttons = [];
      list.replaceChildren();
      status.textContent = i18n.t("unqueriedCount").replace("{count}", total).replace("{shown}", rows.length);
      if (!rows.length) list.append(dom.element("p", {
        className: "mwi-git-empty", text: i18n.t(search.value ? "unqueriedNoMatch" : "unqueriedEmpty")
      }));
      for (const player of rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
        const row = dom.element("div", { className: "mwi-git-unqueried-row" });
        const info = dom.element("div", { className: "mwi-git-unqueried-info" });
        const name = dom.element("strong", { text: player.currentName, title: player.currentName });
        const sources = sourceLabel(player, i18n);
        info.append(name, dom.element("span", { text: sources, title: sources }));
        const button = dom.element("button", {
          className: "mwi-git-button", type: "button",
          text: i18n.t(pending.has(player.normalizedName) ? "unqueriedQuerying" : "unqueriedQuery"),
          attributes: { "aria-label": `${i18n.t("unqueriedQuery")} ${player.currentName}` }
        });
        button.dataset.queryPlayer = player.normalizedName;
        button.setAttribute("aria-disabled", String(pending.has(player.normalizedName)));
        button.addEventListener("click", () => {
          if (pending.has(player.normalizedName)) return;
          if (!controller.queryProfile(player.currentName)) {
            status.textContent = i18n.t("profileQueryUnavailable");
            return;
          }
          pending.set(player.normalizedName, root.setTimeout(() => {
            pending.delete(player.normalizedName);
            render();
            status.textContent = i18n.t("unqueriedTimeout").replace("{name}", player.currentName);
          }, app.config.profileTimeoutMs));
          button.setAttribute("aria-disabled", "true");
          button.textContent = i18n.t("unqueriedQuerying");
        });
        buttons.push(button);
        row.append(info, button);
        list.append(row);
      }
      previous.disabled = page === 0;
      next.disabled = (page + 1) * PAGE_SIZE >= rows.length;
      count.textContent = `${rows.length ? page + 1 : 0} / ${Math.ceil(rows.length / PAGE_SIZE)}`;
      pagination.hidden = rows.length <= PAGE_SIZE;
      if (oldIndex >= 0) (buttons.find((button) => button.dataset.queryPlayer === focusedName) ||
        buttons[Math.min(oldIndex, buttons.length - 1)] || search).focus();
    }

    search.addEventListener("input", () => { page = 0; render(); });
    previous.addEventListener("click", () => { page -= 1; render(); });
    next.addEventListener("click", () => { page += 1; render(); });
    return {
      element,
      update(nextData, nextIdentity, visible) {
        data = nextData;
        if (identity?.characterId !== nextIdentity?.characterId || identity?.hostname !== nextIdentity?.hostname) {
          for (const timer of pending.values()) root.clearTimeout(timer);
          pending.clear();
          page = 0;
        }
        identity = nextIdentity;
        if (pending.size) {
          for (const player of data.players || []) {
            if ((!player.lastViewedAt && !player.profileNotFoundAt) || !pending.has(player.normalizedName)) continue;
            root.clearTimeout(pending.get(player.normalizedName));
            pending.delete(player.normalizedName);
            if (player.lastViewedAt) onProfileLoaded(player);
          }
        }
        if (visible) render();
      },
      viewState: () => ({ query: search.value }),
      destroy() { for (const timer of pending.values()) root.clearTimeout(timer); }
    };
  }

  app.unqueriedView = Object.freeze({ create, sourceLabel });
})(globalThis);

// ---- src/ui/panel-shell.js ----
(function initPanelShell(root) {
  "use strict";

  const app = (root.MWIGuildInviteTracker = root.MWIGuildInviteTracker || {});
  const dom = app.dom;

  function createPanel(controller, i18n, initialView = {}) {
    let data = { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] };
    let selectedKey = initialView.selectedKey || null;
    let identity = null;
    let latestQueryKey = initialView.latestQueryKey || null;
    let settingsOpen = Boolean(initialView.settingsOpen);
    let displayPreferences = app.displayPreferences.normalize(initialView.displayPreferences);
    const settings = {
      query: initialView.query || "",
      excludeIronCow: Boolean(initialView.excludeIronCow),
      guildState: initialView.guildState || "all",
      activityState: initialView.activityState || "all",
      engagementState: initialView.engagementState || "all",
      category: initialView.category || "all",
      inviteOutcome: initialView.inviteOutcome || "all",
      followup: initialView.followup || "all",
      growthDays: initialView.growthDays || "all",
      guildDays: initialView.guildDays || "all",
      skill: initialView.skill || "all",
      minSkillLevel: initialView.minSkillLevel || "",
      maxRank: initialView.maxRank || "",
      rankType: initialView.rankType || "all",
      days: initialView.days || "all",
      sort: initialView.sort || "lastViewedAt",
      direction: initialView.direction === "asc" ? "asc" : "desc"
    };
    const initialCollapsed = initialView.collapsed || {};
    const collapsed = {
      filters: Object.hasOwn(initialCollapsed, "filters") ? Boolean(initialCollapsed.filters) : true,
      actions: Object.hasOwn(initialCollapsed, "actions") ? Boolean(initialCollapsed.actions) : true,
      players: Boolean(initialCollapsed.players),
      timeline: Boolean(initialCollapsed.timeline)
    };
    const playerRowHeight = 49;
    const playerOverscan = 8;
    let currentIndex = null;
    let visiblePlayers = [];
    let playersDirty = true;
    let timelineDirty = true;
    let renderPending = true;
    let scrollFrame = null;
    let scrollFrameIsTimeout = false;
    let lastCategoriesKey = null;
    const toastTimers = new Set();
    const activeToasts = new Set();

    app.styles.installStyles();
    const launcher = dom.element("button", {
      className: "",
      text: i18n.t("launcher"),
      type: "button",
      attributes: { id: "mwi-git-launcher", "aria-haspopup": "dialog", "aria-expanded": "false", hidden: "" }
    });
    const backdrop = dom.element("div", { className: "mwi-git-backdrop", attributes: { hidden: "" } });
    const panel = dom.element("section", {
      className: "mwi-git-panel",
      attributes: { role: "dialog", "aria-modal": "true", "aria-labelledby": "mwi-git-title" }
    });
    const shell = dom.element("div", { className: "mwi-git-shell" });
    let nativeMode = false;
    let nativeHideHandler = null;

    function isOpen() {
      return nativeMode ? !panel.hidden : !backdrop.hidden;
    }

    const header = dom.element("header", { className: "mwi-git-header" });
    const titleBlock = dom.element("div", { className: "mwi-git-title-block" });
    const title = dom.element("h2", { className: "mwi-git-title", text: i18n.t("title"), attributes: { id: "mwi-git-title" } });
    const headerMeta = dom.element("div", { className: "mwi-git-header-meta" });
    const local = dom.element("span", { className: "mwi-git-local", text: i18n.t("localOnly") });
    const identityLabel = dom.element("span", { className: "mwi-git-identity", text: i18n.t("waitIdentity") });
    const versionStatus = app.versionStatus.create(i18n, controller.checkUpdate);
    const summary = dom.element("span", { className: "mwi-git-summary" });
    headerMeta.append(local, identityLabel, summary);
    titleBlock.append(title, headerMeta);
    const settingsButton = dom.element("button", {
      className: "mwi-git-button mwi-git-settings-button",
      text: i18n.t("settings"),
      type: "button",
      attributes: { "aria-controls": "mwi-git-display-settings", "aria-expanded": String(settingsOpen) }
    });
    const close = dom.element("button", { className: "mwi-git-icon-button mwi-git-close-button", text: "×", type: "button", title: i18n.t("close"), attributes: { "aria-label": i18n.t("close") } });
    header.append(titleBlock, settingsButton, close);

    const displaySettings = dom.element("section", {
      className: "mwi-git-display-settings",
      attributes: { id: "mwi-git-display-settings", "aria-label": i18n.t("settings") }
    });
    const settingsTitle = dom.element("h3", { text: i18n.t("indicatorLocations") });

    function displaySwitch(key, labelKey, hintId = null) {
      const input = dom.element("input", {
        className: "mwi-git-switch",
        type: "checkbox",
        attributes: { role: "switch", "data-display-location": key }
      });
      input.checked = displayPreferences[key];
      if (hintId) input.setAttribute("aria-describedby", hintId);
      const label = dom.element("label", { className: "mwi-git-switch-row" });
      label.append(dom.element("span", { text: i18n.t(labelKey) }), input);
      input.addEventListener("change", () => {
        displayPreferences = controller.setDisplayPreferences({
          ...displayPreferences,
          [key]: input.checked
        });
      });
      return label;
    }

    displaySettings.append(
      settingsTitle,
      displaySwitch("leaderboard", "showOnLeaderboards"),
      displaySwitch("chat", "showInChat"),
      displaySwitch("social", "showInSocial")
    );
    const chatFilterSwitch = displaySwitch("chatUnqueriedOnly", "chatUnqueriedOnly", "mwi-git-chat-filter-hint");
    chatFilterSwitch.classList.add("mwi-git-chat-filter-setting");
    displaySettings.append(chatFilterSwitch, dom.element("p", {
      className: "mwi-git-chat-filter-hint",
      text: i18n.t("chatUnqueriedOnlyHint"),
      attributes: { id: "mwi-git-chat-filter-hint" }
    }));
    const guildCount = dom.element("p", {
      className: "mwi-git-filter-help",
      text: i18n.t("guildDirectoryLoading"),
      attributes: { role: "status", "data-guild-directory-count": "" }
    });
    const exportGuilds = dom.element("button", {
      className: "mwi-git-button",
      text: i18n.t("exportGuildDirectory"),
      type: "button"
    });
    exportGuilds.disabled = true;
    exportGuilds.addEventListener("click", async () => {
      exportGuilds.disabled = true;
      try {
        await controller.exportGuildDirectory();
      } catch (error) {
        console.error("[邀请助手] Guild directory export failed", error);
        toast(i18n.t("guildDirectoryExportFailed"));
      } finally {
        exportGuilds.disabled = false;
      }
    });
    const guildActions = dom.element("div", { className: "mwi-git-filter-actions" });
    guildActions.append(exportGuilds);
    displaySettings.append(
      dom.element("h3", { text: i18n.t("guildDirectory") }),
      guildCount,
      dom.element("p", { className: "mwi-git-filter-help", text: i18n.t("guildDirectoryHelp") }),
      guildActions
    );
    displaySettings.hidden = !settingsOpen;
    settingsButton.addEventListener("click", () => {
      settingsOpen = !settingsOpen;
      displaySettings.hidden = !settingsOpen;
      settingsButton.setAttribute("aria-expanded", String(settingsOpen));
    });

    const toolbar = dom.element("div", { className: "mwi-git-toolbar" });
    const search = dom.element("input", { className: "mwi-git-input mwi-git-player-search", type: "search", attributes: { placeholder: i18n.t("search"), "aria-label": i18n.t("search") } });
    const guildState = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allGuildStates") } });
    for (const [value, key] of [["all", "allGuildStates"], ["none", "noGuild"], ["joined", "hasGuild"], ["unknown", "unknown"]]) {
      guildState.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
    }
    const activityState = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allActivityStates") } });
    for (const [value, key] of [["all", "allActivityStates"], ["work", "activityWork"], ["offline", "activityOffline"], ["none", "activityNone"], ["unrecorded", "activityUnrecorded"]]) {
      activityState.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
    }
    const engagementState = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allEngagementStates") } });
    for (const [value, key] of [["all", "allEngagementStates"], ["playing", "recentOrInferredPlaying"], ["online", "engagementOnline"], ["offline", "engagementOffline"]]) {
      engagementState.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
    }
    const category = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allCategories") } });
    const inviteOutcome = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allInviteOutcomes") } });
    inviteOutcome.append(dom.element("option", { text: i18n.t("allInviteOutcomes"), attributes: { value: "all" } }));
    inviteOutcome.append(dom.element("option", { text: i18n.t("neverSubmitted"), attributes: { value: "never_submitted" } }));
    for (const value of ["pending", "sent", "already_in_guild", "already_invited", "guild_full", "mode_mismatch", "not_found", "blocked", "rate_limited", "timeout", "ambiguous", "unknown_error"]) {
      inviteOutcome.append(dom.element("option", { text: i18n.t(value), attributes: { value } }));
    }
    const days = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("allTime") } });
    for (const [value, key] of [["all", "allTime"], ["7", "last7Days"], ["30", "last30Days"], ["90", "last90Days"]]) {
      days.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
    }
    const sort = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t("sortRecentView") } });
    for (const [value, key] of [["lastViewedAt", "sortRecentView"], ["lastInvitedAt", "sortRecentInvite"], ["rank", "sortRank"], ["totalLevel", "sortTotalLevel"], ["name", "sortName"]]) {
      sort.append(dom.element("option", { text: i18n.t(key), attributes: { value } }));
    }
    search.value = settings.query;
    guildState.value = settings.guildState;
    activityState.value = settings.activityState;
    engagementState.value = settings.engagementState;
    inviteOutcome.value = settings.inviteOutcome;
    days.value = settings.days;
    sort.value = settings.sort;
    toolbar.append(guildState, activityState, engagementState, category, inviteOutcome, days, sort);
    const recruitment = dom.element("details", { className: "mwi-git-recruitment" });
    recruitment.open = [settings.followup, settings.growthDays, settings.guildDays, settings.skill].some((value) => value !== "all") || Boolean(settings.maxRank);
    recruitment.append(dom.element("summary", { text: i18n.t("recruitmentFilters") }));
    const recruitmentControls = dom.element("div", { className: "mwi-git-recruitment-controls" });
    const controls = new Map();
    const validations = new Map();
    function selection(key, label, values) {
      const select = dom.element("select", { className: "mwi-git-select", attributes: { "aria-label": i18n.t(label) } });
      for (const [value, text] of values) select.append(dom.element("option", { text, attributes: { value } }));
      select.value = settings[key];
      select.addEventListener("change", () => {
        settings[key] = select.value;
        if (key === "skill") controls.get("minSkillLevel").disabled = select.value === "all";
        renderAfterFilterChange(true);
      });
      controls.set(key, select);
      const wrapper = dom.element("label", { className: "mwi-git-filter-field" });
      wrapper.append(dom.element("span", { text: i18n.t(label) }), select);
      recruitmentControls.append(wrapper);
      return select;
    }
    selection("followup", "followupLabel", [["all", i18n.t("allFollowups")], ...["never_invited", "not_reviewed", "still_none", "joined_own", "joined_other", "joined_unknown", "not_sent"].map((value) => [value, i18n.t(`followup_${value}`)])]);
    selection("growthDays", "growthDays", [["all", i18n.t("growthAny")], ["7", i18n.t("growth7")], ["30", i18n.t("growth30")]]);
    selection("guildDays", "guildDays", [["all", i18n.t("guildAny")], ["7", i18n.t("guild7")], ["30", i18n.t("guild30")]]);
    const skillOptions = ["milking", "foraging", "woodcutting", "cheesesmithing", "crafting", "tailoring", "cooking", "brewing", "alchemy", "enhancing", "stamina", "intelligence", "attack", "melee", "defense", "ranged", "magic"];
    selection("skill", "skill", [["all", i18n.t("allSkills")], ...skillOptions.map((value) => [value, i18n.category(value)])]);
    for (const key of ["minSkillLevel", "maxRank"]) {
      const input = dom.element("input", { className: "mwi-git-input", type: "number", attributes: { min: "1", step: "1", "aria-label": i18n.t(key) } });
      const validation = dom.element("span", { className: "mwi-git-warning", text: i18n.t("positiveInteger"), attributes: { hidden: "", id: `mwi-git-${key}-error` } });
      validations.set(key, validation);
      input.value = settings[key];
      if (key === "minSkillLevel") input.disabled = settings.skill === "all";
      input.addEventListener("input", () => {
        settings[key] = input.value;
        const valid = input.value === "" || Number.isInteger(Number(input.value)) && Number(input.value) > 0;
        validation.hidden = valid;
        input.setAttribute("aria-invalid", String(!valid));
        input.setAttribute("aria-describedby", `mwi-git-${key}-error`);
        renderAfterFilterChange(true);
      });
      const label = dom.element("label", { className: "mwi-git-filter-field" });
      label.append(dom.element("span", { text: i18n.t(key) }), input, validation);
      recruitmentControls.append(label);
      controls.set(key, input);
    }
    selection("rankType", "rankType", [["all", i18n.t("allRankTypes")], ...["standard", "steam_standard", "ironcow", "steam_ironcow"].map((value) => [value, i18n.leaderboardType(value)])]);
    const preset = dom.element("button", { className: "mwi-git-button", text: i18n.t("recentCandidates"), type: "button" });
    const invitable = dom.element("button", { className: "mwi-git-button", text: i18n.t("invitableCandidates"), type: "button", title: i18n.t("invitableCandidatesHelp") });
    const recentViewed = dom.element("button", { className: "mwi-git-button", text: i18n.t("sortRecentView"), type: "button" });
    const reset = dom.element("button", { className: "mwi-git-button", text: i18n.t("resetFilters"), type: "button" });
    function resetFilters() {
      settings.excludeIronCow = false;
      for (const [key, control] of [["query", search], ["guildState", guildState], ["activityState", activityState], ["engagementState", engagementState], ["category", category], ["inviteOutcome", inviteOutcome], ["days", days], ...controls]) {
        settings[key] = ["query", "minSkillLevel", "maxRank"].includes(key) ? "" : "all";
        control.value = settings[key];
      }
      controls.get("minSkillLevel").disabled = true;
      for (const key of ["minSkillLevel", "maxRank"]) {
        controls.get(key).setAttribute("aria-invalid", "false");
        validations.get(key).hidden = true;
      }
    }
    preset.addEventListener("click", () => {
      resetFilters();
      settings.guildState = guildState.value = "none";
      for (const [key, value] of [["growthDays", "7"], ["guildDays", "7"], ["followup", "never_invited"]]) {
        settings[key] = controls.get(key).value = value;
      }
      settings.sort = sort.value = "totalLevel";
      settings.direction = "desc";
      recruitment.open = true;
      renderAfterFilterChange(true);
    });
    recentViewed.addEventListener("click", () => {
      resetFilters();
      settings.sort = sort.value = "lastViewedAt";
      settings.direction = "desc";
      selectedKey = null;
      playersDirty = true;
      if (collapsed.players) playersToggle.click();
      renderAfterFilterChange(true);
    });
    reset.addEventListener("click", () => { resetFilters(); renderAfterFilterChange(true); });
    invitable.addEventListener("click", () => {
      resetFilters();
      settings.guildState = guildState.value = "none";
      settings.engagementState = engagementState.value = "playing";
      settings.inviteOutcome = inviteOutcome.value = "never_submitted";
      settings.excludeIronCow = true;
      settings.sort = sort.value = "totalLevel";
      settings.direction = "desc";
      selectedKey = null;
      playersDirty = true;
      if (collapsed.players) playersToggle.click();
      renderAfterFilterChange(true);
    });
    const filterActions = dom.element("div", { className: "mwi-git-filter-actions" });
    filterActions.append(preset);
    recruitment.append(filterActions, recruitmentControls, dom.element("p", { className: "mwi-git-filter-help", text: i18n.t("filterHelp") }));
    toolbar.append(recruitment);

    const actions = dom.element("div", { className: "mwi-git-actions" });
    const exportJson = dom.element("button", { className: "mwi-git-button", text: i18n.t("exportJson"), type: "button" });
    const exportCsv = dom.element("button", { className: "mwi-git-button", text: i18n.t("exportCsv"), type: "button" });
    const importJson = dom.element("button", { className: "mwi-git-button", text: i18n.t("importJson"), type: "button" });
    const importSocial = dom.element("button", { className: "mwi-git-button", text: i18n.t("importSocial"), type: "button" });
    const maintenance = dom.element("button", { className: "mwi-git-button", text: i18n.t("maintenance"), type: "button" });
    const clear = dom.element("button", { className: "mwi-git-button mwi-git-button--danger", text: i18n.t("clear"), type: "button" });
    const file = dom.element("input", { type: "file", attributes: { accept: "application/json,text/plain,.json,.txt", hidden: "" } });
    actions.append(exportJson, exportCsv, importJson, importSocial, maintenance, clear, file);

    const filterSection = dom.element("section", { className: "mwi-git-collapsible" });
    const actionSection = dom.element("section", { className: "mwi-git-collapsible" });
    const body = dom.element("div", { className: "mwi-git-body" });
    const listPane = dom.element("section", { className: "mwi-git-list-pane", attributes: { "aria-label": i18n.t("players") } });
    const list = dom.element("div");
    const queryResult = dom.element("p", { className: "mwi-git-query-result", attributes: { role: "status", hidden: "" } });
    const detailPane = dom.element("section", { className: "mwi-git-detail-pane", attributes: { "aria-label": i18n.t("timeline") } });
    const detailContent = dom.element("div", { className: "mwi-git-detail-content" });

    function createSectionToggle(sectionKey, labelKey, content) {
      const label = i18n.t(labelKey);
      const labelNode = dom.element("span", { text: label });
      const chevron = dom.element("span", { className: "mwi-git-section-chevron", attributes: { "aria-hidden": "true" } });
      const toggle = dom.element("button", { className: "mwi-git-section-toggle", type: "button" });
      toggle.append(labelNode, chevron);

      function applyState() {
        const isCollapsed = collapsed[sectionKey];
        toggle.setAttribute("aria-expanded", String(!isCollapsed));
        toggle.setAttribute("aria-label", `${i18n.t(isCollapsed ? "expandSection" : "collapseSection")}：${label}`);
        content.hidden = isCollapsed;
        toggle.parentElement.dataset.collapsed = String(isCollapsed);
        body.dataset.playersCollapsed = String(collapsed.players);
        body.dataset.timelineCollapsed = String(collapsed.timeline);
      }

      toggle.addEventListener("click", () => {
        collapsed[sectionKey] = !collapsed[sectionKey];
        applyState();
        if (sectionKey === "players") {
          if (collapsed.players) dom.clear(list);
          else renderPlayers();
        }
        if (sectionKey === "timeline") {
          if (collapsed.timeline) dom.clear(detailContent);
          else renderTimeline();
        }
      });
      root.queueMicrotask(applyState);
      return toggle;
    }

    const quickFilters = dom.element("div", { className: "mwi-git-filter-actions mwi-git-quick-filters" });
    quickFilters.append(invitable, recentViewed, reset, search);
    const quickFilterHelp = dom.element("p", { className: "mwi-git-filter-help mwi-git-quick-filter-help", text: i18n.t("invitableCandidatesHelp"), attributes: { role: "status" } });
    function updateQuickFilterState() {
      quickFilterHelp.hidden = !(settings.excludeIronCow && settings.guildState === "none" && settings.engagementState === "playing" && settings.inviteOutcome === "never_submitted" && settings.sort === "totalLevel" && settings.direction === "desc");
    }
    updateQuickFilterState();
    filterSection.append(quickFilters, quickFilterHelp, createSectionToggle("filters", "filtersSection", toolbar), toolbar);
    actionSection.append(createSectionToggle("actions", "dataSection", actions), actions);
    displaySettings.append(actionSection);
    const playersToggle = createSectionToggle("players", "players", list);
    listPane.append(playersToggle, queryResult, list);
    const timelineToggle = createSectionToggle("timeline", "timeline", detailContent);
    detailPane.append(timelineToggle, detailContent);
    body.append(listPane, detailPane);
    const unqueried = app.unqueriedView.create(controller, i18n, initialView.unqueried, (player) => {
      latestQueryKey = selectedKey = player.playerKey;
      playersDirty = timelineDirty = true;
      if (collapsed.players) playersToggle.click();
      if (collapsed.timeline) timelineToggle.click();
      listPane.scrollTop = detailPane.scrollTop = 0;
    });
    const workspace = dom.element("div", { className: "mwi-git-workspace" });
    workspace.append(unqueried.element, body);
    shell.append(header, versionStatus.element, displaySettings, filterSection, workspace);
    panel.append(shell);
    backdrop.append(panel);

    function toast(message) {
      const node = dom.element("div", { className: "mwi-git-toast", text: message, attributes: { role: "status" } });
      root.document.body.append(node);
      activeToasts.add(node);
      const timer = root.setTimeout(() => {
        toastTimers.delete(timer);
        activeToasts.delete(node);
        node.remove();
      }, 3500);
      toastTimers.add(timer);
    }

    function selectedPlayer() {
      return data.players.find((player) => player.playerKey === selectedKey) || null;
    }

    function renderMetadata() {
      summary.textContent = i18n.summary({
        players: data.players.length,
        observations: data.profileObservations.length,
        invites: data.inviteEvents.length,
        leaderboardCaptures: (data.leaderboardCaptures || []).length
      });
      identityLabel.textContent = identity
        ? identity.characterName
        : i18n.t("waitIdentity");
    }

    function renderCategories() {
      const recordedCategories = [...new Set([
        ...data.profileObservations.map((event) => event.leaderboard?.categoryHrid),
        ...(data.leaderboardEntries || []).map((event) => event.categoryHrid)
      ].filter(Boolean))];
      const categories = typeof i18n.sortCategories === "function"
        ? i18n.sortCategories(recordedCategories)
        : recordedCategories.sort();
      const categoriesKey = categories.join("|");
      const previousCategory = settings.category;
      if (categoriesKey !== lastCategoriesKey) {
        lastCategoriesKey = categoriesKey;
        category.replaceChildren(dom.element("option", { text: i18n.t("allCategories"), attributes: { value: "all" } }));
        for (const value of categories) category.append(dom.element("option", { text: i18n.category(value), attributes: { value } }));
      }
      settings.category = categories.includes(previousCategory) ? previousCategory : "all";
      category.value = settings.category;
    }

    function renderPlayers(options = {}) {
      if (!isOpen() || collapsed.players) {
        playersDirty = true;
        return;
      }
      currentIndex = currentIndex || app.core.dataIndex(data);
      if (playersDirty || options.refilter) {
        visiblePlayers = app.core.filterPlayers(
          data.players,
          settings,
          data.inviteEvents,
          data.profileObservations,
          data.leaderboardEntries,
          currentIndex
        );
        const latest = data.players.find((player) => player.playerKey === latestQueryKey);
        queryResult.hidden = !latest;
        if (latest) {
          const matches = visiblePlayers.some((player) => player.playerKey === latestQueryKey);
          queryResult.textContent = i18n.t(matches ? "unqueriedResultPinned" : "unqueriedResultOutsideFilters").replace("{name}", latest.currentName);
          visiblePlayers = [latest, ...visiblePlayers.filter((player) => player.playerKey !== latestQueryKey)];
        }
        playersDirty = false;
        if (options.resetScroll) listPane.scrollTop = 0;
      }
      if (selectedKey && !data.players.some((player) => player.playerKey === selectedKey)) selectedKey = null;
      if (!selectedKey && visiblePlayers.length) {
        selectedKey = visiblePlayers[0].playerKey;
        timelineDirty = true;
      }
      const window = app.historyView.virtualWindow(
        visiblePlayers.length,
        Math.max(0, listPane.scrollTop - 34 - (queryResult.hidden ? 0 : queryResult.offsetHeight || 0)),
        listPane.clientHeight || 600,
        playerRowHeight,
        playerOverscan
      );
      app.historyView.renderPlayerList(list, data, settings, selectedKey, i18n, (key) => {
        selectedKey = key;
        timelineDirty = true;
        renderPlayers();
        renderTimeline();
      }, {
        players: visiblePlayers,
        dataIndex: currentIndex,
        rowHeight: playerRowHeight,
        identity,
        ...window
      });
    }

    function renderTimeline() {
      if (!isOpen() || collapsed.timeline) {
        timelineDirty = true;
        return;
      }
      currentIndex = currentIndex || app.core.dataIndex(data);
      app.historyView.renderTimeline(detailContent, selectedPlayer(), data, i18n, async () => {
        if (!root.confirm(i18n.t("confirmDelete"))) return;
        try {
          await controller.deletePlayer(selectedKey);
          selectedKey = null;
          await controller.refresh();
        } catch (error) {
          console.error("[邀请助手] Delete player failed", error);
        }
      }, (name) => {
        if (!controller.openProfile(name)) toast(i18n.t("profileUnavailable"));
      }, currentIndex, settings);
      timelineDirty = false;
    }

    function render() {
      renderMetadata();
      if (!isOpen()) {
        renderPending = true;
        return;
      }
      renderPending = false;
      unqueried.update(data, identity, true);
      renderCategories();
      renderPlayers({ refilter: playersDirty });
      if (timelineDirty) renderTimeline();
    }

    function open() {
      if (nativeMode) panel.hidden = false;
      else backdrop.hidden = false;
      launcher.setAttribute("aria-expanded", "true");
      if (renderPending || playersDirty || timelineDirty) render();
      else renderMetadata();
      Promise.resolve(controller.refresh()).catch((error) => console.error("[邀请助手] Refresh failed", error));
      versionStatus.check();
      settingsButton.focus();
    }
    function hide() {
      if (nativeMode) panel.hidden = true;
      else backdrop.hidden = true;
      launcher.setAttribute("aria-expanded", "false");
      if (!nativeMode && !launcher.hidden) launcher.focus();
    }
    function requestHide() {
      if (nativeMode && nativeHideHandler) nativeHideHandler();
      else hide();
    }
    launcher.addEventListener("click", open);
    close.addEventListener("click", requestHide);
    backdrop.addEventListener("click", (event) => { if (event.target === backdrop) requestHide(); });
    backdrop.addEventListener("keydown", (event) => { if (event.key === "Escape") requestHide(); });
    function renderAfterFilterChange(affectsTimeline = false) {
      latestQueryKey = null;
      updateQuickFilterState();
      const previousSelected = selectedKey;
      playersDirty = true;
      renderPlayers({ refilter: true, resetScroll: true });
      if (affectsTimeline || timelineDirty || selectedKey !== previousSelected) renderTimeline();
    }
    search.addEventListener("input", () => { settings.query = search.value; renderAfterFilterChange(false); });
    guildState.addEventListener("change", () => { settings.guildState = guildState.value; renderAfterFilterChange(false); });
    activityState.addEventListener("change", () => { settings.activityState = activityState.value; renderAfterFilterChange(false); });
    engagementState.addEventListener("change", () => { settings.engagementState = engagementState.value; renderAfterFilterChange(false); });
    category.addEventListener("change", () => { settings.category = category.value; renderAfterFilterChange(true); });
    inviteOutcome.addEventListener("change", () => { settings.inviteOutcome = inviteOutcome.value; renderAfterFilterChange(false); });
    days.addEventListener("change", () => { settings.days = days.value; renderAfterFilterChange(false); });
    sort.addEventListener("change", () => {
      settings.sort = sort.value;
      settings.direction = sort.value === "name" || sort.value === "rank" ? "asc" : "desc";
      renderAfterFilterChange(false);
    });
    listPane.addEventListener("scroll", () => {
      if (!isOpen() || collapsed.players || scrollFrame !== null) return;
      if (typeof root.requestAnimationFrame === "function") {
        scrollFrameIsTimeout = false;
        scrollFrame = root.requestAnimationFrame(() => {
          scrollFrame = null;
          renderPlayers();
        });
      } else {
        scrollFrameIsTimeout = true;
        scrollFrame = root.setTimeout(() => {
          scrollFrame = null;
          renderPlayers();
        }, 0);
      }
    });
    exportJson.addEventListener("click", () => {
      Promise.resolve(controller.exportJson()).catch((error) => console.error("[邀请助手] Export JSON failed", error));
    });
    exportCsv.addEventListener("click", () => {
      Promise.resolve(controller.exportCsv()).catch((error) => console.error("[邀请助手] Export CSV failed", error));
    });
    importJson.addEventListener("click", () => file.click());
    maintenance.addEventListener("click", async () => {
      maintenance.disabled = true;
      try {
        const prepared = await controller.prepareMaintenance();
        const report = await app.importExportDialog.showMaintenanceDialog(prepared, i18n, controller.applyMaintenance);
        if (report) toast(i18n.t("maintenanceSuccess"));
      } catch (_error) {
        toast(i18n.t("maintenanceFailed"));
      } finally {
        maintenance.disabled = false;
      }
    });
    async function importText(text) {
      try {
        const prepared = await controller.prepareImport(text);
        const strategy = await app.importExportDialog.showImportDialog(prepared.preview, i18n);
        if (!strategy) return;
        const report = await controller.applyImport(prepared.backup, strategy);
        toast(`${i18n.t("importSuccess")} · +${report.addedPlayers || 0} ${i18n.t("players")}`);
        await controller.refresh();
      } catch (error) {
        console.error("[邀请助手] Import failed", error);
        toast(i18n.t("importFailed"));
      }
    }
    importSocial.addEventListener("click", async () => {
      const text = await app.importExportDialog.showSocialTextDialog(i18n);
      if (text !== null) await importText(text);
    });
    file.addEventListener("change", async () => {
      const selected = file.files?.[0];
      file.value = "";
      if (!selected) return;
      try {
        if (selected.size > app.config.maxImportBytes) throw new Error("backup_too_large");
        await importText(await selected.text());
      } catch (error) {
        console.error("[邀请助手] Import failed", error);
        toast(i18n.t("importFailed"));
      }
    });
    clear.addEventListener("click", async () => {
      if (!root.confirm(i18n.t("confirmClear"))) return;
      try {
        await controller.clear();
        selectedKey = null;
        await controller.refresh();
      } catch (error) {
        console.error("[邀请助手] Clear failed", error);
      }
    });
    function mount() {
      root.document.body.append(launcher, backdrop);
      renderMetadata();
    }
    function mountNative(host, onRequestHide) {
      nativeMode = true;
      nativeHideHandler = typeof onRequestHide === "function" ? onRequestHide : null;
      close.remove();
      launcher.hidden = true;
      backdrop.hidden = true;
      panel.hidden = true;
      panel.classList.add("mwi-git-panel--native");
      panel.setAttribute("role", "region");
      panel.removeAttribute("aria-modal");
      host.append(panel);
    }
    function restoreOverlay() {
      if (!nativeMode) return;
      nativeMode = false;
      nativeHideHandler = null;
      header.append(close);
      panel.hidden = false;
      panel.classList.remove("mwi-git-panel--native");
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      backdrop.append(panel);
      backdrop.hidden = true;
    }
    function enableFallback() {
      if (!nativeMode) launcher.hidden = false;
    }
    function disableFallback() {
      launcher.hidden = true;
    }
    function setData(next) {
      const normalized = next || { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] };
      if (normalized === data) return;
      data = normalized;
      currentIndex = null;
      playersDirty = true;
      timelineDirty = true;
      unqueried.update(data, identity, false);
      renderMetadata();
      if (isOpen()) render();
      else renderPending = true;
    }
    function setIdentity(next) {
      if (identity?.characterId !== next?.characterId || identity?.hostname !== next?.hostname) latestQueryKey = null;
      identity = next;
      unqueried.update(data, identity, false);
      render();
    }
    function destroy() {
      if (scrollFrame !== null) {
        if (scrollFrameIsTimeout) root.clearTimeout?.(scrollFrame);
        else root.cancelAnimationFrame?.(scrollFrame);
        scrollFrame = null;
      }
      for (const timer of toastTimers) root.clearTimeout?.(timer);
      toastTimers.clear();
      for (const node of activeToasts) node.remove();
      activeToasts.clear();
      unqueried.destroy();
      versionStatus.destroy();
      launcher.remove();
      backdrop.remove();
      panel.remove();
    }

    function viewState() {
      return {
        ...settings,
        selectedKey,
        latestQueryKey,
        unqueried: unqueried.viewState(),
        settingsOpen,
        displayPreferences: { ...displayPreferences },
        collapsed: { ...collapsed },
        open: isOpen(),
        renderPending
      };
    }

    return {
      mount,
      mountNative,
      restoreOverlay,
      enableFallback,
      disableFallback,
      open,
      resumeNative() {
        panel.hidden = false;
        launcher.setAttribute("aria-expanded", "true");
      },
      openNative: open,
      hide,
      hideNative: hide,
      isNativeMounted: () => nativeMode && panel.isConnected,
      element: panel,
      setData,
      setIdentity,
      setGuildDirectory(guilds) {
        guildCount.textContent = guilds === null ? i18n.t("guildDirectoryLoading")
          : i18n.t("guildDirectoryCount").replace("{count}", String(guilds.length));
        exportGuilds.disabled = !guilds?.length;
      },
      render,
      toast,
      destroy,
      viewState
    };
  }

  app.panelShell = Object.freeze({ createPanel });
})(globalThis);

// ---- src/ui/planner-game-reader.js ----
// Generated from the planning assistant's web/game-reader.js by scripts/sync-plugin-game-reader.mjs.
(function () {
  "use strict";
  const userscriptPage = typeof unsafeWindow === "undefined" ? globalThis : unsafeWindow;
  const pageWindow = userscriptPage.wrappedJSObject || userscriptPage;
  function mixedCombatSlots(rows, category) {
    const result = { food: Array(3).fill(null), drinks: Array(3).fill(null) };
    const pending = [];
    for (const item of rows) {
      const id = typeof item === "string" ? item : (item?.itemHrid ?? item?.hrid);
      const field = category(id);
      if (!field) continue;
      const slots = result[field];
      const index = item?.slotIndex;
      if (Number.isInteger(index) && index >= 0 && index < 3) slots[index] = id;
      else pending.push({ slots, id });
    }
    for (const { slots, id } of pending) {
      const index = slots.indexOf(null);
      if (index >= 0) slots[index] = id;
    }
    return result;
  }
  var KNOWN_HRIDS = {},
    UNIQUE_TO_BUFF = {};
  for (const [u, k, base, step] of [
    ["experience", "experience", 0.2, 0.005],
    ["combat", "combat_drop_quantity", 0.2, 0.005],
    ["gathering", "gathering_quantity", 0.2, 0.005],
    ["production", "production_efficiency", 0.14, 0.003],
    ["enhancing", "enhancing_speed", 0.2, 0.005]
  ]) {
    const hrid = (KNOWN_HRIDS[k] = "/community_buff_types/" + k);
    UNIQUE_TO_BUFF["/buff_uniques/" + u + "_community_buff"] = { hrid, base, step };
  }
  var ALLOWED_SLOTS = new Set(
    "head,body,legs,feet,hands,weapon,off_hand,pouch,back,neck,earrings,ring,charm,belt".split(",")
  );
  var ks = new Set([...ALLOWED_SLOTS, "trinket"]);
  var MONSTER_TAILS =
    "cyclops,dryad,frost_sniper,giant_mantis,giant_scorpion,mimic,pyre_hunter,salamander,shadow_archer,siren".split(
      ","
    );
  var LIFE_SKILL_TAILS =
    "milking,foraging,woodcutting,cheesesmithing,crafting,tailoring,cooking,brewing,alchemy,enhancing".split(",");
  var upgradeFieldMap =
    "damage:CombatDamage,attack_speed:AttackSpeed,cast_speed:CastSpeed,critical_rate:CriticalRate,experience:Experience,skilling_speed:SkillActionSpeed,skilling_efficiency:SkillingEfficiency,skilling_success:SkillingSuccess,skilling_double_progress:SkillingDoubleProgress"
      .split(",")
      .map((p) => {
        const [k, f] = p.split(":");
        return [k, "labyrinth" + f + "Level"];
      });
  var TIER_KEYS = "beginner,novice,adept,veteran,elite,champion".split(",");
  var achTierSet = new Set(TIER_KEYS);
  var achRe = /^\/buff_uniques\/achievement_(beginner|novice|adept|veteran|elite|champion)_/;
  var shRe = /^\/guild_buffs\/([a-z0-9_]+)_(?:combat|skilling)$/;
  var shaK = (() => {
    const k = [];
    for (let n = 2; k.length < 64; n++) {
      let p = 1;
      for (let d = 2; d * d <= n; d++)
        if (n % d === 0) {
          p = 0;
          break;
        }
      if (p) k.push(Math.floor((Math.cbrt(n) % 1) * 4294967296));
    }
    return k;
  })();
  var mEnc = mEnc || null,
    mFib = mFib || null,
    mNod = mNod || null,
    mPrf = mPrf || new Map();

  function plannerCharacterName(character) {
    return (
      [
        character?.characterName,
        character?.name,
        character?.displayName,
        character?.playerName,
        character?.character?.name,
        character?.character?.characterName,
        character?.player?.name
      ]
        .find((name) => typeof name === "string" && name.trim())
        ?.trim()
        .slice(0, 64) || ""
    );
  }

  function gameFibers(element) {
    const node = element?.wrappedJSObject || element;
    return node
      ? Object.getOwnPropertyNames(node)
          .filter((key) => /^__react(?:Fiber|Container|InternalInstance)\$/.test(key))
          .map((key) => node[key])
      : [];
  }

  function findMwiGameState(lang = globalThis.document?.documentElement?.lang) {
    const english = /^en(?:-|$)/i.test(lang || "");
    const host = String(location.hostname || "")
      .toLowerCase()
      .replace(/^www\./, "");
    if (location.protocol !== "https:" || !/^(?:test\.)?milkywayidle(?:cn)?\.com$/.test(host))
      throw Error(english ? "Open this bookmark on a Milky Way Idle game page." : "请在银河奶牛游戏页面读取。");
    const doc = pageWindow.document || document;
    const characterOf = (s) => s?.character ?? s?.characterDTO ?? s?.characterInfo;
    const valid = (fiber) => {
      const s = fiber?.stateNode?.state;
      return characterOf(s)?.id &&
        !s.isLoading &&
        !s.isFullDisconnected &&
        s.characterItemMap &&
        (s.characterSkillMap || s.characterSkills)
        ? s
        : null;
    };
    let state;
    const cf = mFib?.deref?.();
    if (cf && !(mNod?.deref?.()?.isConnected === true && (state = valid(cf)))) mFib = mNod = null;
    const cache = (f, n) => {
      if (typeof WeakRef < "u" && n?.isConnected === true) {
        mFib = new WeakRef(f);
        mNod = new WeakRef(n);
      }
    };
    if (!state) {
      for (const node of doc.querySelectorAll('[class*="GamePage_gamePage"], [class^="GamePage"]')) {
        for (let f of gameFibers(node)) {
          for (let depth = 0; f && depth < 64; depth++, f = f.return)
            if ((state = valid(f))) {
              cache(f, node);
              break;
            }
          if (state) break;
        }
        if (state) break;
      }
    }
    for (const game of state ? [] : [pageWindow.mwiHelper?.game, pageWindow.mwi?.game]) {
      state = valid({ stateNode: { state: game?.state ?? game } });
      if (state) break;
    }
    if (!state) {
      const root = doc.getElementById("root"),
        rawRoot = root?.wrappedJSObject || root,
        seen = new Set();
      const queue = [
        ...gameFibers(root),
        rawRoot?._reactRootContainer,
        rawRoot?._reactRootContainer?._internalRoot
      ].filter(Boolean);
      if (!queue.length && doc.querySelectorAll) {
        for (const el of doc.querySelectorAll("div")) {
          const c = (el?.wrappedJSObject || el)?._reactRootContainer;
          if (c) queue.push(c);
        }
      }
      for (let i = 0; i < queue.length && seen.size < 50000; i++) {
        const f = queue[i];
        if (!f || seen.has(f)) continue;
        seen.add(f);
        if ((state = valid(f))) {
          cache(f, root);
          break;
        }
        for (const n of [f.child, f.sibling, f.current, f.stateNode?.current]) if (n) queue.push(n);
      }
    }
    if (!state)
      throw Error(
        english
          ? "Wait until your character and inventory are visible on the game page, then try again."
          : "角色数据还没加载好。进入游戏主页，等人物和背包显示后再读取。"
      );
    return { host, state, character: characterOf(state) };
  }

  function isGameMap(value) {
    return typeof value?.get === "function" && typeof value?.entries === "function";
  }

  function hasGameEntries(value) {
    return isGameMap(value) ? value.size > 0 : Object.keys(value || {}).length > 0;
  }

  function gameEntry(value, key) {
    return isGameMap(value) ? (value.get(key) ?? value.get(String(key))) : value?.[key];
  }

  function gameEntries(value, numericKeys = false) {
    if (isGameMap(value)) return [...value.entries()];
    if (numericKeys && Array.isArray(value)) return value.map((v, i) => [i, v]);
    return Object.entries(value || {});
  }

  function extractLiveCommunityBuffs(state, character) {
    const num = (v) => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) return Number(v.trim());
      return null;
    };
    const byHrid = new Map();
    const record = (rawHrid, level, expireTime = null) => {
      const tail = String(rawHrid || "")
        .split("/")
        .pop();
      const hrid = KNOWN_HRIDS[tail] || (String(rawHrid || "").startsWith("/community_buff_types/") ? rawHrid : null);
      const lv = num(level);
      if (!hrid || !(lv > 0)) return;
      const prev = byHrid.get(hrid);
      if (!prev || lv > prev.level) {
        byHrid.set(hrid, {
          hrid,
          level: Math.min(20, Math.round(lv)),
          expireTime: expireTime || prev?.expireTime || null
        });
      }
    };

    for (const key of ["communityBuffs", "activeCommunityBuffs", "communityBuffMap", "communityBuffDict"]) {
      const src = state?.[key];
      if (!src) continue;
      for (const [k, v] of gameEntries(src, true)) {
        if (!v) continue;
        if (typeof v === "number") {
          record(k, v);
        } else if (typeof v === "object") {
          const exp = v.expireTime || v.expiresAt || v.endTime || null;
          if (exp && typeof exp === "string") {
            const ts = Date.parse(exp);
            if (Number.isFinite(ts) && ts <= Date.now()) continue;
          }
          record(v.hrid || v.communityBuffTypeHrid || v.typeHrid || k, v.level ?? v.currentLevel ?? v.buffLevel, exp);
        }
      }
    }

    const actMap =
      state?.communityActionTypeBuffsDict || state?.communityActionTypeBuffsMap || state?.communityActionTypeBuffs;
    if (actMap) {
      for (const [, list] of gameEntries(actMap, true)) {
        for (const b of Array.isArray(list) ? list : []) {
          if (!b || typeof b !== "object") continue;
          const spec = UNIQUE_TO_BUFF[b.uniqueHrid];
          if (!spec) continue;
          if (b.level > 0) {
            record(spec.hrid, b.level, b.expireTime || null);
          } else {
            const boost = num(b.flatBoost) ?? num(b.ratioBoost) ?? 0;
            if (boost >= spec.base - 1e-4) {
              const derived = Math.max(1, Math.min(20, Math.round((boost - spec.base) / spec.step) + 1));
              record(spec.hrid, derived, b.expireTime || null);
            }
          }
        }
      }
    }

    let mooPass = null;
    const mpMap = state?.mooPassActionTypeBuffsDict || state?.mooPassActionTypeBuffsMap || state?.mooPassBuffsMap;
    if (mpMap != null) mooPass = gameEntries(mpMap, true).some(([, v]) => Array.isArray(v) && v.length > 0);
    if (mooPass === null && Array.isArray(state?.mooPassBuffs)) mooPass = state.mooPassBuffs.length > 0;
    if (mooPass === null) {
      for (const src of [state, state?.characterInfo, character, state?.user, state?.account]) {
        const exp = src?.mooPassExpireTime || src?.mooPassExpiresAt;
        if (typeof exp === "string" && exp) {
          const ts = Date.parse(exp);
          if (Number.isFinite(ts)) {
            mooPass = ts > Date.now();
            break;
          }
        } else if (typeof src?.hasMooPass === "boolean") {
          mooPass = src.hasMooPass;
          break;
        }
      }
    }

    const doc = pageWindow.document || (typeof document < "u" ? document : null);
    if ((byHrid.size === 0 || mooPass === null) && doc?.querySelectorAll) {
      const icons =
        doc.querySelectorAll('[class*="Header_"] svg use,[class*="Buff"] svg use,[class*="buff"] svg use') || [];
      for (const useEl of icons) {
        if (typeof useEl?.getAttribute !== "function") continue;
        const href = String(useEl.getAttribute("href") || useEl.getAttribute("xlink:href") || "");
        if (!href) continue;
        const container =
          (typeof useEl.closest === "function" &&
            useEl.closest('[class*="Buff"], [class*="buff"], [class*="Header_"]')) ||
          useEl.parentElement?.parentElement;
        if (!container) continue;
        const text = (container.textContent || "").trim();
        if (mooPass === null && /moo_pass/i.test(href)) {
          if (
            /\d+\s*[dhm秒分时天]/i.test(text) ||
            (typeof container.closest === "function" && container.closest('[class*="Header"]'))
          ) {
            mooPass = true;
          }
        }
        const lvMatch = text.match(/Lv\.?\s*(\d{1,2})/i);
        if (lvMatch) {
          for (const [key, hrid] of Object.entries(KNOWN_HRIDS)) {
            if (href.includes("#" + key) || href.endsWith("/" + key)) {
              record(hrid, Number(lvMatch[1]));
            }
          }
        }
      }
    }

    return {
      schema: "mwi-community-buffs-live-v1",
      observedAt: Date.now(),
      mooPass: mooPass === null ? false : Boolean(mooPass),
      buffs: [...byHrid.values()]
    };
  }

  function parseGameWearable(raw) {
    if (typeof raw === "string") {
      const parts = raw.split("::");
      if (parts.length < 4) return null;
      return { locationHrid: parts[1], itemHrid: parts[2], enhancementLevel: Number(parts[3]) || 0 };
    }
    if (raw?.itemHrid)
      return {
        locationHrid: raw.itemLocationHrid,
        itemHrid: raw.itemHrid,
        enhancementLevel: Number(raw.enhancementLevel) || 0
      };
    return null;
  }

  function copyGameTriggers(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((t) => t?.dependencyHrid && t.conditionHrid && t.comparatorHrid)
      .map((t) => ({
        dependencyHrid: String(t.dependencyHrid),
        conditionHrid: String(t.conditionHrid),
        comparatorHrid: String(t.comparatorHrid),
        value: Number.isFinite(Number(t.value)) ? Number(t.value) : 0
      }));
  }

  function isGameItemHrid(value) {
    return /^\/items\/[a-z0-9_]+$/.test(value);
  }

  function readCombatSlots(abilityAt, food, drinks, abilityRules, supplyRules, preset = false) {
    const setup = {},
      triggerMap = {};
    const hasRuleMap = (map) => Boolean(map && typeof map === "object" && !Array.isArray(map));
    const saveRules = (id, map) => {
      const rules = gameEntry(map, id);
      if (preset || hasRuleMap(map) || Array.isArray(rules)) triggerMap[id] = copyGameTriggers(rules);
    };
    if (abilityAt) {
      setup.abilities = Array.from({ length: 5 }, (_, i) => {
        const ability = abilityAt(i + 1);
        const id = ability?.abilityHrid;
        if (!/^\/abilities\/[a-z0-9_]+$/.test(id)) return null;
        saveRules(id, abilityRules);
        return ability;
      });
    }
    for (const [field, rows] of [
      ["food", food],
      ["drinks", drinks]
    ]) {
      if (!rows) continue;
      setup[field] = Array.from({ length: 3 }, (_, i) => {
        const row = gameEntry(rows, i);
        const id = typeof row === "string" ? row : row?.itemHrid;
        if (!isGameItemHrid(id)) return null;
        saveRules(id, supplyRules);
        return id;
      });
    }
    if (setup.abilities || setup.food || setup.drinks) {
      return preset || abilityRules || supplyRules || Object.keys(triggerMap).length ? { ...setup, triggerMap } : setup;
    }
  }

  function readNativeLoadoutPanel(characterId) {
    const doc = pageWindow.document || document;
    let empty;
    for (const element of doc.querySelectorAll('[class*="LoadoutsPanel"], [class*="SkillActionDetail"]')) {
      for (const first of gameFibers(element)) {
        for (let fiber = first, depth = 0; fiber && depth < 80; fiber = fiber.return, depth++) {
          const { stateNode, memoizedProps } = fiber;
          for (const source of [stateNode?.state, stateNode?.props, memoizedProps]) {
            const owner =
              source?.character?.id ?? source?.characterInfo?.characterID ?? source?.characterInfo?.characterId;
            const loadouts = source?.characterLoadoutDict ?? source?.characterLoadoutMap;
            if (Number(owner) !== Number(characterId) || source?.isLoading || source?.isFullDisconnected || !loadouts)
              continue;
            if (hasGameEntries(loadouts)) return loadouts;
            empty = loadouts;
          }
        }
      }
    }
    return empty;
  }

  function sanitizeGameTalisman(raw, fallbackId = null, overrideSlotIndex = null) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rawType = typeof raw.talismanTypeHrid === "string" ? raw.talismanTypeHrid.trim() : "";
    const talismanTypeHrid = /^\/talisman_types\/[a-z0-9_]+$/.test(rawType) ? rawType : "/talisman_types/combat";
    const rawSlot = overrideSlotIndex != null ? overrideSlotIndex : raw.slotIndex;
    const slotNum = Number(rawSlot ?? 0);
    const slotIndex = Number.isInteger(slotNum) && slotNum >= 0 && slotNum <= 6 ? slotNum : 0;
    const modifiers = [];
    // Strictly read active modifiers only; ignore unconfirmed reroll pendingModifiers.
    for (const m of Array.isArray(raw.modifiers) ? raw.modifiers : []) {
      if (modifiers.length >= 8) break;
      const hrid = typeof m?.hrid === "string" ? m.hrid.trim() : "";
      if (!/^\/talisman_modifiers\/[a-z0-9_]+$/.test(hrid)) continue;
      const g = Number(m.grade ?? 1);
      const grade = Number.isFinite(g) ? Math.max(1, Math.min(6, Math.floor(g))) : 1;
      modifiers.push({ hrid, grade });
    }
    const idNum = Number(raw.id ?? fallbackId);
    return {
      ...(Number.isSafeInteger(idNum) && idNum > 0 ? { id: idNum } : {}),
      talismanTypeHrid,
      slotIndex,
      modifiers
    };
  }

  function extractCharacterTalismans(state) {
    const rawMap = state?.characterTalismanMap ?? state?.characterTalismanDict ?? state?.characterTalismans;
    const talismanById = new Map();
    if (rawMap == null || typeof rawMap !== "object") {
      return { talismanById, talismans: [], slottedTalismans: [], hasSource: false };
    }
    const talismans = [];
    const slottedBySlot = new Map();
    for (const [key, raw] of gameEntries(rawMap, true)) {
      const clean = sanitizeGameTalisman(raw, key);
      if (!clean) continue;
      if (clean.id) talismanById.set(clean.id, clean);
      talismans.push(clean);
      if (clean.slotIndex >= 1 && clean.slotIndex <= 6 && !slottedBySlot.has(clean.slotIndex)) {
        slottedBySlot.set(clean.slotIndex, {
          ...(clean.id ? { id: clean.id } : {}),
          talismanTypeHrid: clean.talismanTypeHrid,
          slotIndex: clean.slotIndex,
          modifiers: clean.modifiers.map((m) => ({ ...m }))
        });
      }
    }
    const slottedTalismans = [...slottedBySlot.values()].sort((a, b) => a.slotIndex - b.slotIndex);
    return { talismanById, talismans, slottedTalismans, hasSource: true };
  }

  function resolveLoadoutTalismans(talismanIdMap, talismanById, directSlotted = null) {
    if (talismanIdMap != null && typeof talismanIdMap === "object") {
      const bySlot = new Map();
      for (const [slotKey, rawTid] of gameEntries(talismanIdMap, true)) {
        const slotIndex = Number(slotKey);
        const tid = Number(rawTid);
        if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 6 || bySlot.has(slotIndex)) continue;
        if (!Number.isSafeInteger(tid) || tid <= 0) continue;
        const hit = talismanById?.get(tid);
        if (!hit) continue;
        bySlot.set(slotIndex, {
          talismanTypeHrid: hit.talismanTypeHrid,
          slotIndex,
          modifiers: hit.modifiers.map((m) => ({ ...m }))
        });
      }
      return [...bySlot.values()].sort((a, b) => a.slotIndex - b.slotIndex);
    }
    if (Array.isArray(directSlotted)) {
      const bySlot = new Map();
      for (const row of directSlotted) {
        const clean = sanitizeGameTalisman(row);
        if (!clean || clean.slotIndex < 1 || clean.slotIndex > 6 || bySlot.has(clean.slotIndex)) continue;
        bySlot.set(clean.slotIndex, {
          talismanTypeHrid: clean.talismanTypeHrid,
          slotIndex: clean.slotIndex,
          modifiers: clean.modifiers
        });
      }
      return [...bySlot.values()].sort((a, b) => a.slotIndex - b.slotIndex);
    }
    return undefined;
  }

  function extractGameLoadouts(source, items, abilities, talismanById = null) {
    if (!source || typeof source !== "object") return undefined;
    const ca = "/action_types/combat";
    const lv = new Map((abilities || []).map((r) => [r.abilityHrid, r.level]));
    const best = new Map();
    for (const { itemHrid: h, itemLocationHrid: l, enhancementLevel: e, count: c } of items) {
      if (c > 0 && !String(l).includes("market")) best.set(h, Math.max(best.get(h) || 0, e || 0));
    }
    const ord = (e) => {
      const v = e?.ordinal ?? e?.sortIndex ?? e?.order ?? e?.displayOrder;
      const s = typeof v === "string" ? v.trim() : v;
      if (s == null || s === "" || typeof s === "boolean") return;
      const n = +s;
      return Number.isFinite(n) ? n : String(s);
    };
    const picked = [];
    let rec = false;
    const rr = gameEntries(source),
      doc = pageWindow.document || document,
      da = "data-loadout-id";
    const dm = rr.length > 1 && !rr.some(([, e]) => ord(e) !== undefined) && doc?.querySelectorAll ? new Map() : null;
    if (dm)
      for (const el of doc.querySelectorAll("[" + da + "]")) {
        const i = +(el.getAttribute?.(da) ?? el.dataset?.loadoutId);
        if (i > 0 && !dm.has(i)) dm.set(i, dm.size);
      }
    const rows = rr.sort(([ak, a], [bk, b]) => {
      const ai = +(a?.id ?? ak),
        bi = +(b?.id ?? bk);
      const dp = dm?.size ? (dm.get(ai) ?? 1e9) - (dm.get(bi) ?? 1e9) : 0;
      if (dp) return dp;
      const ao = ord(a) ?? 0,
        bo = ord(b) ?? 0;
      return ao !== bo ? (Number.isFinite(ao - bo) ? ao - bo : ao < bo ? -1 : 1) : ai - bi;
    });
    for (const [k, e] of rows) {
      const id = +(e?.id ?? k),
        name = typeof e?.name === "string" ? e.name.trim().slice(0, 80) : "";
      if (!Number.isSafeInteger(id) || id <= 0 || !name || !e.wearableMap || typeof e.wearableMap !== "object")
        continue;
      rec = true;
      if (e.actionTypeHrid !== ca) continue;
      const eq = {};
      let th = false;
      for (const [loc, ref] of gameEntries(e.wearableMap)) {
        const it = parseGameWearable(ref);
        if (!it || !isGameItemHrid(it.itemHrid)) continue;
        const sn = String(loc || it.locationHrid || "")
          .split("/")
          .pop();
        const sl = sn === "main_hand" || sn === "two_hand" ? "weapon" : sn;
        if (!ks.has(sl) || (sl === "weapon" && th)) continue;
        const el = e.useExactEnhancement ? it.enhancementLevel : (best.get(it.itemHrid) ?? it.enhancementLevel);
        eq[sl] = { itemHrid: it.itemHrid, enhancementLevel: Math.max(0, Math.min(20, Math.floor(el))) };
        if (sn === "two_hand") th = true;
      }
      if (th) delete eq.off_hand;
      const abAt =
        e.abilityMap &&
        ((i) => {
          const h = gameEntry(e.abilityMap, i);
          return { abilityHrid: h, level: Math.max(1, lv.get(h) || 1) };
        });
      const setup = readCombatSlots(
        abAt,
        e.foodItemHrids,
        e.drinkItemHrids,
        e.abilityCombatTriggersMap,
        e.consumableCombatTriggersMap,
        true
      );
      const slottedTalismans = resolveLoadoutTalismans(e.talismanIdMap, talismanById, e.slottedTalismans);
      const o = ord(e),
        n = typeof o === "number" ? o : o !== undefined || dm?.size ? picked.length : undefined;
      const preset = {
        id,
        name,
        ...(Number.isFinite(n) ? { ordinal: n } : {}),
        actionTypeHrid: ca,
        equipment: eq,
        ...setup,
        ...(slottedTalismans !== undefined ? { slottedTalismans } : {})
      };
      if (
        Object.keys(eq).length ||
        slottedTalismans?.length ||
        [preset.abilities, preset.food, preset.drinks].some((l) => l?.some(Boolean))
      )
        picked.push(preset);
      if (picked.length === 100) break;
    }
    return rec || !rows.length ? picked : undefined;
  }

  function extractLabyrinthProfile(state, character, items, abilities, talismanById = null) {
    const resolvedTalismanById = talismanById ?? extractCharacterTalismans(state).talismanById;
    const num = (v) => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(v.trim())) return Number(v.trim());
      return null;
    };
    const toPascal = (tail) =>
      String(tail || "")
        .split("_")
        .filter(Boolean)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
        .join("");
    const clampUpgrade = (v) => {
      const n = num(v);
      return n === null ? null : Math.max(0, Math.min(12, Math.floor(n)));
    };

    let detected = false;
    const info =
      state?.characterInfo && typeof state.characterInfo === "object"
        ? state.characterInfo
        : character && typeof character === "object"
          ? character
          : {};
    const upgrades = {
      damage: 0,
      attack_speed: 0,
      cast_speed: 0,
      critical_rate: 0,
      experience: 0,
      skilling_speed: 0,
      skilling_efficiency: 0,
      skilling_success: 0,
      skilling_double_progress: 0
    };
    for (const [key, field] of upgradeFieldMap) {
      const val = clampUpgrade(info?.[field] ?? character?.[field]);
      if (val !== null) {
        upgrades[key] = val;
        detected = true;
      }
    }

    const lab =
      state?.characterLabyrinth && typeof state.characterLabyrinth === "object" ? state.characterLabyrinth : null;
    const setting =
      state?.characterSetting && typeof state.characterSetting === "object" ? state.characterSetting : null;
    const runActive = Boolean(
      lab &&
      ((Array.isArray(lab.roomData) && lab.roomData.length > 0) ||
        (typeof lab.pathData === "string" && lab.pathData.trim().length > 2) ||
        (Array.isArray(lab.pathData) && lab.pathData.length > 0) ||
        state?.labyrinthRoomProgress ||
        (Array.isArray(state?.labyrinthBattleMonsters) && state.labyrinthBattleMonsters.length > 0))
    );
    const hasSettingCrates = Boolean(
      setting &&
      (Object.hasOwn(setting, "labyrinthCoffeeCrateHrid") || Object.hasOwn(setting, "labyrinthFoodCrateHrid"))
    );
    const hasLabCrates = Boolean(
      lab && (Object.hasOwn(lab, "coffeeCrateItemHrid") || Object.hasOwn(lab, "foodCrateItemHrid"))
    );
    const hasSettingTeaCrate = Boolean(setting && Object.hasOwn(setting, "labyrinthTeaCrateHrid"));
    const hasLabTeaCrate = Boolean(lab && Object.hasOwn(lab, "teaCrateItemHrid"));
    let coffeeCrate = "";
    let foodCrate = "";
    let teaCrate = "";
    let cratesDetected = false;
    let teaCrateDetected = false;
    if (hasSettingCrates && (!runActive || !hasLabCrates)) {
      coffeeCrate = String(setting.labyrinthCoffeeCrateHrid || "");
      foodCrate = String(setting.labyrinthFoodCrateHrid || "");
      cratesDetected = true;
      detected = true;
    } else if (hasLabCrates) {
      coffeeCrate = String(lab.coffeeCrateItemHrid || "");
      foodCrate = String(lab.foodCrateItemHrid || "");
      cratesDetected = true;
      if (coffeeCrate || foodCrate) detected = true;
    }
    if (hasSettingTeaCrate && (!runActive || !hasLabTeaCrate)) {
      teaCrate = String(setting.labyrinthTeaCrateHrid || "");
      teaCrateDetected = true;
      detected = true;
    } else if (hasLabTeaCrate) {
      teaCrate = String(lab.teaCrateItemHrid || "");
      teaCrateDetected = true;
      if (teaCrate) detected = true;
    }
    const crates = { coffee: coffeeCrate, food: foodCrate, tea: teaCrate };

    const maxEnhByItem = new Map();
    for (const it of Array.isArray(items) ? items : []) {
      if (!it?.itemHrid || !(Number(it.count) > 0) || String(it.itemLocationHrid || "").includes("market")) continue;
      const enh = Math.max(0, Math.min(20, Math.floor(Number(it.enhancementLevel || 0))));
      const prev = maxEnhByItem.get(it.itemHrid);
      if (prev === undefined || enh > prev) maxEnhByItem.set(it.itemHrid, enh);
    }
    const abilityLevelByHrid = new Map();
    for (const ab of Array.isArray(abilities) ? abilities : []) {
      if (!ab?.abilityHrid) continue;
      const lv = num(ab.level);
      if (lv !== null && lv > 0) abilityLevelByHrid.set(ab.abilityHrid, Math.floor(lv));
    }
    for (const [k, v] of gameEntries(state?.characterAbilityMap ?? state?.characterAbilityDict, true)) {
      const hrid = String(v?.abilityHrid || k || "");
      const lv = num(typeof v === "number" ? v : (v?.level ?? v?.currentLevel));
      if (hrid && lv !== null && lv > 0 && !abilityLevelByHrid.has(hrid)) {
        abilityLevelByHrid.set(hrid, Math.floor(lv));
      }
    }

    const lookupLoadout = (dict, id) => {
      if (!dict || !(id > 0)) return null;
      if (isGameMap(dict)) return gameEntry(dict, id) || null;
      if (dict[id]) return dict[id];
      if (dict[String(id)]) return dict[String(id)];
      for (const val of Object.values(dict)) {
        if (Number(val?.id) === id) return val;
      }
      return null;
    };
    const loadoutDict = state?.characterLoadoutDict ?? state?.characterLoadoutMap ?? null;
    const globalTriggerDict = state?.abilityCombatTriggersDict ?? state?.abilityCombatTriggersMap ?? null;
    const loadouts = {};
    const assignedLoadoutIds = new Set();
    const skipThresholds = {};

    if (setting) {
      let curAb = null;
      for (const tail of MONSTER_TAILS) {
        const monsterHrid = "/monsters/" + tail;
        const suffix = toPascal(tail);
        const skipKey = "labyrinthSkip" + suffix;
        if (Object.hasOwn(setting, skipKey)) {
          const sk = num(setting[skipKey]);
          if (sk !== null) {
            skipThresholds[monsterHrid] = Math.floor(sk);
            detected = true;
          }
        }
        const loadoutKey = "labyrinthLoadout" + suffix;
        const loadoutId = Number(setting[loadoutKey] || 0);
        if (!(loadoutId > 0)) continue;
        const rawLoadout = loadoutDict ? lookupLoadout(loadoutDict, loadoutId) : null;
        if (rawLoadout && rawLoadout.actionTypeHrid !== "/action_types/combat" && rawLoadout.actionTypeHrid !== "") {
          continue;
        }
        assignedLoadoutIds.add(Math.floor(loadoutId));
        detected = true;
        if (!rawLoadout) continue;
        const equipment = {};
        let th = false;
        for (const [locKey, rawRef] of gameEntries(rawLoadout.wearableMap, true)) {
          const parsed = parseGameWearable(rawRef);
          if (!parsed || typeof parsed.itemHrid !== "string" || !parsed.itemHrid) continue;
          if (parsed.itemHrid.includes("task_badge")) continue;
          const rawSlot = String(locKey || parsed.locationHrid || "")
            .replace(/^\/item_locations\//, "")
            .replace(/^\/equipment_types\//, "");
          const slot = rawSlot === "main_hand" || rawSlot === "two_hand" ? "weapon" : rawSlot;
          if (!ALLOWED_SLOTS.has(slot) || (slot === "weapon" && th)) continue;
          const enh = rawLoadout.useExactEnhancement
            ? parsed.enhancementLevel
            : (maxEnhByItem.get(parsed.itemHrid) ?? parsed.enhancementLevel);
          equipment[slot] = { itemHrid: parsed.itemHrid, enhancementLevel: Math.max(0, Math.min(20, Math.floor(enh))) };
          if (rawSlot === "two_hand") th = true;
        }
        if (th) delete equipment.off_hand;
        const rawAbMap = rawLoadout.abilityMap || {};
        const useCurrentAbilities = rawLoadout.actionTypeHrid === "" && gameEntries(rawAbMap, true).length === 0;
        if (useCurrentAbilities && !curAb) {
          curAb = {};
          const rawCur = state?.characterAbilityMap ?? state?.characterAbilityDict ?? state?.characterAbilities;
          for (const [, v] of gameEntries(rawCur, true)) {
            const sn = Number(v?.slotNumber || 0);
            if (sn >= 1 && sn <= 5 && v?.abilityHrid) curAb[sn] = String(v.abilityHrid);
          }
        }
        const abMap = useCurrentAbilities ? curAb : rawAbMap;
        const abList = [];
        for (let slot = 1; slot <= 5; slot += 1) {
          const abHrid = String(gameEntry(abMap, slot) || "");
          if (!abHrid) {
            abList.push({ abilityHrid: "", level: 1 });
          } else {
            abList.push({ abilityHrid: abHrid, level: abilityLevelByHrid.get(abHrid) || 1 });
          }
        }
        const rawTrigMap = useCurrentAbilities ? null : rawLoadout.abilityCombatTriggersMap;
        const rawTrigEntries = gameEntries(rawTrigMap, true);
        const triggerMap = {};
        if (rawTrigEntries.length > 0) {
          for (const [k, v] of rawTrigEntries) {
            if (!String(k).startsWith("/abilities/")) continue;
            triggerMap[String(k)] = copyGameTriggers(v);
          }
          for (const ab of abList) {
            if (!ab.abilityHrid) continue;
            if (!Object.hasOwn(triggerMap, ab.abilityHrid)) {
              triggerMap[ab.abilityHrid] = [];
            }
          }
        } else if (globalTriggerDict) {
          for (const ab of abList) {
            if (!ab.abilityHrid) continue;
            const gVal = gameEntry(globalTriggerDict, ab.abilityHrid);
            if (Array.isArray(gVal)) {
              triggerMap[ab.abilityHrid] = copyGameTriggers(gVal);
            }
          }
        }
        const slottedTalismans = resolveLoadoutTalismans(
          rawLoadout.talismanIdMap,
          resolvedTalismanById,
          rawLoadout.slottedTalismans
        );
        loadouts[monsterHrid] = {
          loadoutId: Math.floor(loadoutId),
          name: String(rawLoadout.name || ""),
          equipment,
          abilities: abList,
          triggerMap,
          ...(slottedTalismans !== undefined ? { slottedTalismans } : {})
        };
      }
    }

    const skillingLoadouts = {};
    if (setting) {
      for (const sk of LIFE_SKILL_TAILS) {
        const suffix = toPascal(sk);
        const loadoutKey = "labyrinthLoadout" + suffix;
        const loadoutId = Number(setting[loadoutKey] || 0);
        if (!(loadoutId > 0)) continue;
        const rawLoadout = loadoutDict ? lookupLoadout(loadoutDict, loadoutId) : null;
        if (!rawLoadout) continue;
        const toolSlot = sk + "_tool";
        const equipment = {};
        for (const [locKey, rawRef] of gameEntries(rawLoadout.wearableMap, true)) {
          const parsed = parseGameWearable(rawRef);
          if (!parsed || typeof parsed.itemHrid !== "string" || !parsed.itemHrid) continue;
          const rawSlot = String(locKey || parsed.locationHrid || "")
            .replace(/^\/item_locations\//, "")
            .replace(/^\/equipment_types\//, "");
          if (rawSlot !== toolSlot && !ALLOWED_SLOTS.has(rawSlot)) continue;
          const enh = rawLoadout.useExactEnhancement
            ? parsed.enhancementLevel
            : (maxEnhByItem.get(parsed.itemHrid) ?? parsed.enhancementLevel);
          equipment[rawSlot] = {
            itemHrid: parsed.itemHrid,
            enhancementLevel: Math.max(0, Math.min(20, Math.floor(enh)))
          };
        }
        const slottedTalismans = resolveLoadoutTalismans(
          rawLoadout.talismanIdMap,
          resolvedTalismanById,
          rawLoadout.slottedTalismans
        );
        skillingLoadouts[sk] = {
          loadoutId: Math.floor(loadoutId),
          name: String(rawLoadout.name || ""),
          equipment,
          ...(slottedTalismans !== undefined ? { slottedTalismans } : {})
        };
        detected = true;
      }
    }

    if (!detected) return null;
    return {
      source: "game-live",
      upgrades,
      crates,
      ...(cratesDetected ? { cratesDetected: true } : {}),
      ...(teaCrateDetected ? { teaCrateDetected: true } : {}),
      loadouts,
      ...(Object.keys(skillingLoadouts).length > 0 ? { skillingLoadouts } : {}),
      ...(assignedLoadoutIds.size > 0 ? { assignedLoadoutCount: Math.min(10, assignedLoadoutIds.size) } : {}),
      skipThresholds
    };
  }

  function extractCharacterAchievements(state, character) {
    const achievements = {};
    const achievementTiers = {};
    let foundAnySource = false;

    const sources = [
      state?.characterAchievementMap,
      state?.characterAchievementDict,
      state?.characterAchievements,
      state?.completedAchievements,
      state?.achievementMap,
      character?.achievements
    ];
    const isDone = (o) =>
      o?.isCompleted === true || o?.completed === true || Boolean(o?.completedTime || o?.completedAt);
    for (const src of sources) {
      if (!src) continue;
      foundAnySource = true;
      if (Array.isArray(src)) {
        for (const item of src) {
          if (typeof item === "string" && item.startsWith("/achievements/")) {
            achievements[item] = true;
          } else if (item && typeof item === "object") {
            const hrid = String(item.achievementHrid || item.hrid || "");
            if (hrid.startsWith("/achievements/") && isDone(item)) achievements[hrid] = true;
          }
        }
      } else {
        for (const [k, v] of gameEntries(src, true)) {
          if (v === true || v === 1) {
            if (String(k).startsWith("/achievements/")) achievements[String(k)] = true;
          } else if (v && typeof v === "object") {
            const hrid = String(v.achievementHrid || v.hrid || k || "");
            if (hrid.startsWith("/achievements/") && isDone(v)) achievements[hrid] = true;
          }
        }
      }
    }

    for (const mapKey of ["achievementActionTypeBuffsMap", "achievementBuffsMap"]) {
      const buffMap = state?.[mapKey];
      if (!buffMap) continue;
      foundAnySource = true;
      for (const [, list] of gameEntries(buffMap, true)) {
        for (const b of Array.isArray(list) ? list : []) {
          const u = String(b?.uniqueHrid || "");
          const m = achRe.exec(u);
          if (m) achievementTiers[m[1]] = true;
        }
      }
    }

    for (const tierKey of ["characterAchievementTierMap", "achievementTierMap", "achievementTiers"]) {
      const tMap = state?.[tierKey];
      if (!tMap) continue;
      foundAnySource = true;
      for (const [k, v] of gameEntries(tMap, true)) {
        const tail = String(v?.achievementTierHrid || v?.tierHrid || k || "")
          .replace(/^\/achievement_tiers\//, "")
          .toLowerCase();
        if (!achTierSet.has(tail)) continue;
        if (v === true || v === 1 || v?.isCompleted === true || v?.completed === true || v?.enabled === true) {
          achievementTiers[tail] = true;
        }
      }
    }

    if (!foundAnySource) return null;
    const fullTiers = {};
    for (const t of TIER_KEYS) fullTiers[t] = Boolean(achievementTiers[t]);
    return {
      achievements,
      achievementTiers: fullTiers
    };
  }

  function mwiSha256Hex(input) {
    const str = String(input ?? "");
    let bytes;
    if (typeof TextEncoder < "u") {
      bytes = (mEnc || (mEnc = new TextEncoder())).encode(str);
    } else {
      const utf8 = unescape(encodeURIComponent(str));
      bytes = new Uint8Array(utf8.length);
      for (let i = 0; i < utf8.length; i++) bytes[i] = utf8.charCodeAt(i);
    }
    const K = shaK;
    let h0 = 0x6a09e667,
      h1 = 0xbb67ae85,
      h2 = 0x3c6ef372,
      h3 = 0xa54ff53a;
    let h4 = 0x510e527f,
      h5 = 0x9b05688c,
      h6 = 0x1f83d9ab,
      h7 = 0x5be0cd19;
    const bitLen = bytes.length * 8;
    const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);
    const W = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 =
          ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
        const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let a = h0,
        b = h1,
        c = h2,
        d = h3,
        e = h4,
        f = h5,
        g = h6,
        h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g;
        g = f;
        f = e;
        e = (d + t1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
  }

  function computeOwnerProof(host, state, character, account = false) {
    const charId = Number(character?.id);
    const rawUid =
      character?.userID ?? character?.userId ?? state?.user?.id ?? state?.userInfo?.userID ?? state?.userInfo?.userId;
    const userId = Number(rawUid);
    const userCreatedAt = typeof state?.user?.createdAt === "string" ? state.user.createdAt.trim() : "";
    if (
      !Number.isSafeInteger(charId) ||
      charId <= 0 ||
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !userCreatedAt
    ) {
      return null;
    }
    const env = host.startsWith("test.") ? "test" : "live";
    const scope = account ? "account-proof-v1|" + env : "owner-proof-v1|" + env + "|" + charId;
    const ck = scope + "|" + userId + "|" + userCreatedAt,
      hit = mPrf.get(ck);
    if (hit) return hit;
    const p = "v1:" + mwiSha256Hex("mwi-" + ck);
    if (mPrf.size >= 32) mPrf.delete(mPrf.keys().next().value);
    mPrf.set(ck, p);
    return p;
  }

  function capturePlannerCharacter(lang, game = findMwiGameState(lang)) {
    const { host, state, character } = game;
    const number = (value) =>
      typeof value === "number"
        ? value
        : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)
          ? Number(value)
          : null;
    function levels(source, key) {
      return source == null
        ? null
        : gameEntries(source).map(([id, v]) => ({
            [key]: v?.[key] || v?.hrid || id,
            level: number(typeof v === "number" ? v : (v?.level ?? v?.currentLevel))
          }));
    }
    let buffs;
    for (const source of [state, character, state.guild]) {
      for (const k of "characterGuildBuffMap,characterGuildBuffDict,characterGuildBuffs,characterGuildBuffLevelMap,characterGuildBuffLevelDict,guildBuffLevelMap,guildBuffLevelDict,guildBuffLevels,guildBuffMap,guildBuffDict".split(
        ","
      ))
        if (source?.[k] != null) {
          buffs = source[k];
          break;
        }
      if (buffs != null) break;
    }
    const items = gameEntries(state.characterItemMap).map(([key, i]) => ({
      stackKey: String(key),
      id: i.id,
      itemHrid: i.itemHrid,
      itemLocationHrid: i.itemLocationHrid,
      count: number(i.count),
      enhancementLevel: number(i.enhancementLevel ?? 0)
    }));
    const rawAbilities = state.characterAbilityMap ?? state.characterAbilityDict ?? state.characterAbilities;
    const abilityRows =
      rawAbilities == null
        ? null
        : gameEntries(rawAbilities).map(([id, v]) => {
            const row = {
              abilityHrid: v?.abilityHrid || v?.hrid || id,
              level: number(typeof v === "number" ? v : (v?.level ?? v?.currentLevel)),
              slotNumber: number(v?.slotNumber)
            };
            const xp = typeof v === "object" && v !== null ? number(v.experience ?? v.xp ?? v.totalExperience) : null;
            if (xp !== null && Number.isFinite(xp) && xp >= 0) {
              row.experience = xp;
            }
            return row;
          });
    const abilities = abilityRows?.map(({ slotNumber: _slotNumber, ...row }) => row) ?? null;
    const equippedAbilities = new Map(
      abilityRows
        ?.filter((row) => row.level > 0)
        .map(({ slotNumber, abilityHrid, level }) => [slotNumber, { abilityHrid, level }])
    );
    const combatAction = "/action_types/combat";
    const foodSlots = state.actionTypeFoodSlotsDict ?? state.actionTypeFoodSlotsMap;
    const drinkSlots = state.actionTypeDrinkSlotsDict ?? state.actionTypeDrinkSlotsMap;
    const currentCombat = readCombatSlots(
      abilityRows && ((slot) => equippedAbilities.get(slot)),
      foodSlots && (gameEntry(foodSlots, combatAction) ?? []),
      drinkSlots && (gameEntry(drinkSlots, combatAction) ?? []),
      state.abilityCombatTriggersDict ?? state.abilityCombatTriggersMap,
      state.consumableCombatTriggersDict ?? state.consumableCombatTriggersMap
    );
    const { talismanById, talismans, slottedTalismans, hasSource: hasTalismans } = extractCharacterTalismans(state);
    const labyrinth = extractLabyrinthProfile(state, character, items, abilities, talismanById);
    const native = state.characterLoadoutDict ?? state.characterLoadoutMap;
    const source = hasGameEntries(native) ? native : (readNativeLoadoutPanel(character.id) ?? native);
    const loadouts = extractGameLoadouts(source, items, abilities, talismanById);
    const ach = extractCharacterAchievements(state, character);
    const ownerProof = computeOwnerProof(host, state, character);
    const rawGameMode =
      character?.gameMode ?? character?.gameModeHrid ?? state?.gameMode ?? state?.characterInfo?.gameMode ?? null;
    const cleanedGameMode =
      typeof rawGameMode === "string"
        ? rawGameMode
            .trim()
            .toLowerCase()
            .replace(/^\/game_modes\//, "")
        : "";
    const gameMode =
      cleanedGameMode === "standard" || cleanedGameMode === "ironcow" || cleanedGameMode === "legacy_ironcow"
        ? cleanedGameMode
        : null;
    const gb = state.guildBuildingLevelDict ?? state.guildBuildingLevelMap,
      hasGb = hasGameEntries(gb);
    return {
      schema: "mwi-planner-character-v1",
      server: "api." + host,
      characterId: character.id,
      name: plannerCharacterName(character),
      observedAt: Date.now(),
      ...(gameMode ? { gameMode } : {}),
      ...(ownerProof ? { ownerProof } : {}),
      skills: gameEntries(state.characterSkillMap || state.characterSkills).map(([key, s]) => ({
        id: s.skillHrid || s.hrid || key,
        level: number(s.level),
        xp: number(s.experience)
      })),
      items,
      ...(hasTalismans ? { slottedTalismans, talismans } : {}),
      ...(loadouts ? { loadouts } : {}),
      ...(currentCombat ? { currentCombat } : {}),
      abilities,
      rooms: levels(state.characterHouseRoomDict ?? state.characterHouseRoomMap, "houseRoomHrid"),
      shrines: [null, 0].includes(character.guildId)
        ? []
        : (levels(buffs ?? null, "guildBuffHrid")?.map((r) => {
            const m = hasGb && shRe.exec(r.guildBuffHrid || "");
            if (!m) return r;
            const rc = gameEntry(gb, "/guild_shrines/" + m[1]);
            const cap = number(typeof rc === "object" && rc !== null ? (rc.level ?? rc.currentLevel) : rc);
            return { ...r, level: Math.min(r.level || 0, Math.max(0, Math.floor(cap ?? 0))) };
          }) ?? null),
      ...(ach ? { achievements: ach.achievements, achievementTiers: ach.achievementTiers } : {}),
      communityBuffs: extractLiveCommunityBuffs(state, character),
      ...(labyrinth ? { labyrinth } : {})
    };
  }

  function isCombatStockItem(item, id = item?.hrid) {
    return Boolean(
      item?.consumableDetail?.usableInActionTypeMap?.["/action_types/combat"] ||
      (item?.categoryHrid === "/item_categories/scroll" &&
        /^\/items\/seal_of_(?:combat_drop|attack_speed|cast_speed|damage|critical_rate|wisdom|rare_find)$/.test(id))
    );
  }

  function capturePlannerCharacterMinimized(lang, itemKinds, forSync, game = findMwiGameState(lang)) {
    const { items, ...full } = capturePlannerCharacter(lang, game);
    const itemDetailMap =
      game.state.initClientData?.itemDetailMap ||
      game.state.clientData?.itemDetailMap ||
      game.state.itemDetailMap ||
      pageWindow.mwiHelper?.initClientData?.itemDetailMap ||
      pageWindow.mwi?.initClientData?.itemDetailMap ||
      game.state.itemDetailDict;
    const hasItemCatalog = Boolean(itemDetailMap || game.state.itemDetailDict || itemKinds);
    const consumableStock = Object.create(null);
    const dedup = new Map();
    let strippedCount = 0;
    for (const { itemHrid, itemLocationHrid, count, enhancementLevel } of items) {
      if (!itemHrid || !Number.isSafeInteger(count) || count <= 0 || String(itemLocationHrid).includes("market")) {
        strippedCount++;
        continue;
      }
      const meta = gameEntry(itemDetailMap, itemHrid) ?? gameEntry(game.state.itemDetailDict, itemHrid);
      const kind = itemKinds?.[itemHrid];
      if (meta ? isCombatStockItem(meta, itemHrid) : kind === "consumable") {
        const total = (consumableStock[itemHrid] || 0) + count;
        if (Number.isSafeInteger(total)) consumableStock[itemHrid] = total;
        continue;
      }
      const worn = /^\/item_locations\/(?!inventory$|market$)[a-z_]+$/.test(itemLocationHrid || "");
      if (
        !(meta
          ? meta.equipmentDetail || meta.categoryHrid === "/item_categories/equipment"
          : kind === "equipment" || (!hasItemCatalog && (worn || Number(enhancementLevel) > 0)))
      ) {
        strippedCount++;
        continue;
      }
      const enh = Math.max(0, Math.floor(Number(enhancementLevel || 0)));
      const key = itemHrid + "@" + enh;
      const prev = dedup.get(key);
      const loc = /^\/item_locations\/[a-z_]+$/.test(itemLocationHrid) ? itemLocationHrid : "/item_locations/inventory";
      if (prev) {
        prev.count += count;
        if (loc !== "/item_locations/inventory") prev.itemLocationHrid = loc;
      } else {
        dedup.set(key, { stackKey: "eq:" + key, itemHrid, itemLocationHrid: loc, count, enhancementLevel: enh });
      }
    }
    const accountProof = forSync && computeOwnerProof(game.host, game.state, game.character, true);
    return {
      ...full,
      ...(accountProof ? { accountProof } : {}),
      privacyMinimized: true,
      items: [...dedup.values()],
      ...(itemDetailMap || itemKinds ? { consumableStock } : {}),
      _localStrippedCount: strippedCount
    };
  }

  // The game mounts this dialog for profile_shared and loadout_shared responses.
  // Read the mounted props so closing the dialog or a different reply cannot change its owner.
  function captureViewedPlannerTeammate(game = findMwiGameState()) {
    const doc = pageWindow.document || document;
    const modal = doc.querySelector?.('[class*="SharableProfile_modalContainer"]');
    for (const fiber of gameFibers(modal)) {
      for (let f = fiber; f; f = f.return) {
        const props = f.stateNode?.props ?? f.memoizedProps;
        const raw = props?.profile || props?.loadout;
        if (!raw?.sharableCharacter) continue;
        const visible = game.state.sharableProfile || game.state.sharableLoadout;
        if (visible && visible !== raw) continue;
        return plannerViewedFragment(game, raw, Boolean(props.loadout), Date.now(), linkReaderOptions());
      }
    }
    return null;
  }

  // GamePage sets partyInfo from the current session's initialization and party_updated messages.
  function plannerPartyInfo(game) {
    if ("partyInfo" in game.state) return game.state.partyInfo;
    const doc = pageWindow.document || document;
    const panel = doc.querySelector?.('[class^="Party_party__"], [class*=" Party_party__"]');
    for (const root of gameFibers(panel)) {
      for (let f = root; f; f = f.return) {
        const props = f.stateNode?.props || f.memoizedProps;
        if (props?.partyInfo?.partySlotMap && Number(props.character?.id) === Number(game.character.id))
          return props.partyInfo;
      }
    }
  }

  function plannerCurrentParty(game, info = plannerPartyInfo(game)) {
    const id = Number(info?.party?.id);
    const ownerId = Number(game.character.id);
    const slotEntries = gameEntries(info?.partySlotMap);
    const slots = slotEntries.map(([, slot]) => slot);
    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !slots.some((slot) => Number(slot?.characterID ?? slot?.characterId) === ownerId)
    ) {
      return { id: 0, members: [] };
    }
    const members = new Map();
    for (const [slotKey, slot] of slotEntries) {
      const characterId = Number(slot?.characterID ?? slot?.characterId);
      if (!Number.isSafeInteger(characterId) || characterId <= 0 || characterId === ownerId) continue;
      const peer = gameEntry(info.sharableCharacterMap, characterId);
      const name = plannerCharacterName(peer) || plannerCharacterName(slot);
      members.set(characterId, {
        characterId,
        name,
        slotId: Number(slot.id ?? slot.slotId ?? slot.slotID ?? slotKey) || 0,
        loadoutId: Number(slot.characterLoadoutID ?? slot.characterLoadoutId) || 0
      });
    }
    const rawAction = [
      info?.party?.actionHrid,
      info?.party?.actionHRID,
      info?.party?.combatActionHrid,
      info?.actionHrid
    ].find((v) => typeof v === "string" && /^\/actions\/combat\/[a-z0-9_]+$/.test(v));
    const actionHrid = rawAction || undefined;
    const rawTierCandidate = info?.party?.difficultyTier ?? info?.party?.tier ?? info?.difficultyTier;
    const rawTier = rawTierCandidate == null || rawTierCandidate === "" ? NaN : Number(rawTierCandidate);
    const difficultyTier = Number.isInteger(rawTier) && rawTier >= 0 && rawTier <= 5 ? rawTier : undefined;
    return {
      id,
      members: [...members.values()].slice(0, 4),
      ...(actionHrid && { actionHrid }),
      ...(difficultyTier != null && { difficultyTier })
    };
  }

  // The popups for party and guild-trial loadouts use the same reply slot.
  // Normalize already viewed game records using the same identity and field checks as the mounted dialog.
  function plannerViewedFragment(
    game,
    raw,
    isLoadout = false,
    observedAt = Date.now(),
    { itemKinds, supplyFields } = {}
  ) {
    if (!raw?.sharableCharacter) return null;
    const char = raw.sharableCharacter;
    const skillRows = gameEntries(raw.characterSkills).map(([, row]) => row);
    const wearables = gameEntries(raw.wearableItemMap).map(([, row]) => row);
    const ids = new Set(
      [
        char.id,
        char.characterID,
        char.characterId,
        raw.characterId,
        ...[...skillRows, ...wearables].map((row) => row?.characterID ?? row?.characterId)
      ]
        .filter((id) => id != null && Number(id) > 0)
        .map(Number)
    );
    if (ids.size !== 1) return null;
    const [characterId] = ids;
    const name =
      plannerCharacterName(char) ||
      plannerCurrentParty(game).members.find((row) => row.characterId === characterId)?.name;
    if (!Number.isSafeInteger(characterId) || characterId <= 0 || characterId === Number(game.character.id) || !name)
      return null;
    const env = game.host.startsWith("test.") ? "test" : "live";
    const meta = { ownerKey: env + ":" + game.character.id, characterId, name, observedAt };
    const detailMap =
      game.state.itemDetailDict ??
      game.state.itemDetailMap ??
      game.state.initClientData?.itemDetailMap ??
      pageWindow.mwiHelper?.initClientData?.itemDetailMap ??
      pageWindow.mwi?.initClientData?.itemDetailMap;
    const isEquipItem = (id) => {
      const detail = gameEntry(detailMap, id);
      if (detail) return Boolean(detail.equipmentDetail || detail.categoryHrid === "/item_categories/equipment");
      return !itemKinds || itemKinds[id] === "equipment";
    };
    const items = wearables.filter(
      (i) =>
        isGameItemHrid(i?.itemHrid) &&
        isEquipItem(i.itemHrid) &&
        (!isLoadout || !gameEntry(raw.missingItemLocationHridMap, i.itemLocationHrid))
    );
    const worn = Object.fromEntries(items.map((i) => [i.itemLocationHrid, i]));
    const equipment =
      extractGameLoadouts(
        {
          1: {
            name: "1",
            ordinal: 0,
            actionTypeHrid: "/action_types/combat",
            wearableMap: worn,
            useExactEnhancement: true
          }
        },
        [],
        []
      )?.[0]?.equipment || {};
    const bySlot = new Map(
      (Array.isArray(raw.equippedAbilities) ? raw.equippedAbilities : [])
        .filter((a) => Number.isInteger(a?.level) && a.level > 0)
        .map((a) => [Number(a.slotNumber), { abilityHrid: a.abilityHrid, level: a.level }])
    );
    const combatAction = "/action_types/combat";
    const supplyCategory = (id) => {
      if (!isGameItemHrid(id)) return null;
      const detail = gameEntry(detailMap, id);
      if (detail) {
        if (!detail.consumableDetail?.usableInActionTypeMap?.[combatAction]) return null;
        const field = supplyFields?.[id] || detail.categoryHrid?.split("/").pop();
        return field === "food" ? "food" : field === "drinks" || field === "drink" ? "drinks" : null;
      }
      if (itemKinds && itemKinds[id] !== "consumable") return null;
      const field = supplyFields?.[id];
      return field === "food" ? "food" : field === "drinks" || field === "drink" ? "drinks" : null;
    };
    const cleanViewedTalismans = (rows) => {
      if (!Array.isArray(rows)) return undefined;
      const bySlotIdx = new Map();
      for (const row of rows.slice(0, 12)) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const slotIndex = Number(row.slotIndex);
        if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 6 || bySlotIdx.has(slotIndex)) continue;
        const rawType = typeof row.talismanTypeHrid === "string" ? row.talismanTypeHrid.trim() : "";
        const talismanTypeHrid = /^\/talisman_types\/[a-z0-9_]+$/.test(rawType) ? rawType : "/talisman_types/combat";
        const modifiers = [];
        for (const m of Array.isArray(row.modifiers) ? row.modifiers : []) {
          if (modifiers.length >= 8) break;
          const hrid = typeof m?.hrid === "string" ? m.hrid.trim() : "";
          if (!/^\/talisman_modifiers\/[a-z0-9_]+$/.test(hrid)) continue;
          const g = Number(m.grade ?? 1);
          modifiers.push({ hrid, grade: Number.isFinite(g) ? Math.max(1, Math.min(6, Math.floor(g))) : 1 });
        }
        bySlotIdx.set(slotIndex, { talismanTypeHrid, slotIndex, modifiers });
      }
      return [...bySlotIdx.values()].sort((a, b) => a.slotIndex - b.slotIndex);
    };
    const slottedTalismans = cleanViewedTalismans(raw.slottedTalismans);
    const readTypedSlots = (rows, expected) =>
      Array.from({ length: 3 }, (_, i) => {
        const row = gameEntry(rows, i);
        const id = typeof row === "string" ? row : row?.itemHrid;
        return supplyCategory(id) === expected ? id : null;
      });
    const actionSlot = (map, dict) => {
      const src = map ?? dict;
      return src && typeof src === "object" ? gameEntry(src, combatAction) : null;
    };
    const rawFood = [
      raw.foodItemHrids,
      raw.combatConsumables?.foodItemHrids,
      raw.foodHrids,
      actionSlot(raw.actionTypeFoodSlotsMap, raw.actionTypeFoodSlotsDict),
      Array.isArray(raw.food) ? raw.food : raw.food?.[combatAction]
    ].find(Array.isArray);
    const rawDrinks = [
      raw.drinkItemHrids,
      raw.combatConsumables?.drinkItemHrids,
      raw.drinkHrids,
      actionSlot(raw.actionTypeDrinkSlotsMap, raw.actionTypeDrinkSlotsDict),
      Array.isArray(raw.drinks) ? raw.drinks : raw.drinks?.[combatAction]
    ].find(Array.isArray);
    let food = rawFood ? readTypedSlots(rawFood, "food") : null;
    let drinks = rawDrinks ? readTypedSlots(rawDrinks, "drinks") : null;
    if (Array.isArray(raw.combatConsumables)) {
      const mixed = mixedCombatSlots(raw.combatConsumables, supplyCategory);
      if (!food || (!food.some(Boolean) && mixed.food.some(Boolean))) food = mixed.food;
      if (!drinks || (!drinks.some(Boolean) && mixed.drinks.some(Boolean))) drinks = mixed.drinks;
    }
    const generalLoadout = isLoadout && raw.actionTypeHrid !== combatAction;
    if (generalLoadout) {
      if (food && !food.some(Boolean)) food = null;
      if (drinks && !drinks.some(Boolean)) drinks = null;
    }
    const combatRules = !generalLoadout;
    const isCombatLoadout = isLoadout && raw.actionTypeHrid === combatAction;
    const hasNullMap = (keys) =>
      combatRules && keys.some((k) => Object.prototype.hasOwnProperty.call(raw, k) && raw[k] === null);
    const abilityRules =
      (combatRules &&
        (raw.abilityCombatTriggersMap ??
          raw.abilityCombatTriggersDict ??
          raw.combatAbilities?.abilityCombatTriggersMap ??
          raw.triggerMap)) ||
      (hasNullMap(["abilityCombatTriggersMap", "abilityCombatTriggersDict"]) ? {} : false);
    const supplyRules =
      (combatRules &&
        (raw.consumableCombatTriggersMap ??
          raw.consumableCombatTriggersDict ??
          raw.combatConsumables?.consumableCombatTriggersMap ??
          raw.triggerMap)) ||
      (hasNullMap(["consumableCombatTriggersMap", "consumableCombatTriggersDict"]) ? {} : false);
    const setup = readCombatSlots(
      Array.isArray(raw.equippedAbilities) && ((i) => bySlot.get(i)),
      food,
      drinks,
      abilityRules,
      supplyRules,
      isCombatLoadout
    );
    if (isLoadout) {
      if (!raw.hasLoadout || !["/action_types/combat", ""].includes(raw.actionTypeHrid)) return null;
      const config = {
        ...(raw.wearableItemMap && { equipment }),
        ...setup,
        ...(slottedTalismans !== undefined ? { slottedTalismans } : {})
      };
      if (!Object.keys(config).length) return null;
      const digest = mwiSha256Hex(JSON.stringify(config)).slice(0, 12);
      const id = String(raw.characterLoadoutId || raw.characterLoadoutID || raw.id || raw.name || digest);
      return {
        ...meta,
        preset: { ...config, id, characterName: name, name: String(raw.name || raw.loadoutName || "").slice(0, 80) }
      };
    }
    const levels = {};
    for (const row of skillRows) {
      const skill = String(row?.skillHrid || "")
        .split("/")
        .pop();
      if (
        ["stamina", "intelligence", "attack", "melee", "defense", "ranged", "magic"].includes(skill) &&
        Number.isInteger(row?.level) &&
        row.level > 0
      )
        levels[skill] = row.level;
    }
    const mapLevels = (map, prefix) =>
      Object.fromEntries(
        gameEntries(map)
          .filter(([key]) => String(key).startsWith(prefix))
          .map(([key, row]) => [key, Number(row?.level ?? row) || 0])
      );
    const player = { ...setup, name };
    if (raw.wearableItemMap) player.equipment = equipment;
    if (slottedTalismans !== undefined) player.slottedTalismans = slottedTalismans;
    if (raw.characterSkills) player.levels = levels;
    if (raw.characterHouseRoomMap) player.houseRooms = mapLevels(raw.characterHouseRoomMap, "/house_rooms/");
    if (raw.guildBuffLevelMap) player.guildBuffs = mapLevels(raw.guildBuffLevelMap, "/guild_buffs/");
    if (Array.isArray(raw.characterAchievements))
      player.achievements = Object.fromEntries(
        raw.characterAchievements
          .filter((a) => a?.isCompleted && a.achievementHrid?.startsWith("/achievements/"))
          .map((a) => [a.achievementHrid, true])
      );
    return { ...meta, player };
  }

  // Only the game's own character-selection endpoint is used for legacy account verification.
  async function plannerSiblingProofs(game, fetchCharacters = globalThis.fetch) {
    if (!fetchCharacters || !game.state.user?.createdAt) return {};
    const test = game.host.startsWith("test.");
    const domain = game.host.replace(/^test\./, "");
    const response = await fetchCharacters("https://" + (test ? "api-test." : "api.") + domain + "/v1/characters", {
      credentials: "include"
    });
    if (!response.ok) return {};
    const { characters } = await response.json();
    if (!Array.isArray(characters) || !characters.some((c) => Number(c.id) === Number(game.character.id))) return {};
    return Object.fromEntries(
      characters
        .slice(0, 4)
        .filter((c) => Number.isSafeInteger(c.id) && c.id > 0)
        .map((c) => [c.id, computeOwnerProof(game.host, game.state, { ...game.character, id: c.id })])
    );
  }

  // Invite history also contains passive roster observations. Only read confirmed profile views.
  function plannerInviteFragment(game, row, readFragment) {
    const viewed = row.requestedView === true || row.source === "chat" || row.source === "leaderboard";
    const p = row.progressSnapshot;
    const observedAt = Date.parse(row.viewedAt);
    if (!viewed || !p || !Number.isFinite(observedAt) || !/^character:\d+$/.test(row.playerKey)) return null;
    const raw = {
      sharableCharacter: { id: Number(row.playerKey.slice("character:".length)), name: row.characterName },
      characterSkills: p.skills,
      equippedAbilities: p.equippedAbilities,
      characterAchievements: p.achievements?.map((a) => ({ ...a, isCompleted: a.completed })),
      wearableItemMap:
        p.equipment && Object.fromEntries(p.equipment.map((i) => [i.slotHrid, { ...i, itemLocationHrid: i.slotHrid }])),
      characterHouseRoomMap: p.houseRooms && Object.fromEntries(p.houseRooms.map((r) => [r.roomHrid, r.level])),
      guildBuffLevelMap: p.guildBuffLevelMap ?? p.guildBuffs ?? row.guildBuffLevelMap,
      combatConsumables: p.combatConsumables ?? row.combatConsumables,
      foodItemHrids: p.foodItemHrids ?? row.foodItemHrids,
      drinkItemHrids: p.drinkItemHrids ?? row.drinkItemHrids,
      actionTypeFoodSlotsMap: p.actionTypeFoodSlotsMap ?? row.actionTypeFoodSlotsMap,
      actionTypeDrinkSlotsMap: p.actionTypeDrinkSlotsMap ?? row.actionTypeDrinkSlotsMap,
      abilityCombatTriggersMap: p.abilityCombatTriggersMap ?? row.abilityCombatTriggersMap,
      consumableCombatTriggersMap: p.consumableCombatTriggersMap ?? row.consumableCombatTriggersMap,
      triggerMap: p.triggerMap ?? row.triggerMap
    };
    return readFragment(game, raw, false, observedAt);
  }

  async function readPlannerInviteViews(game, idb, readFragment = globalThis.MwiPlannerViewedFragment) {
    const dbName = "mwi-guild-invite-tracker";
    if (!idb?.databases) return [];
    const namespace = location.hostname.toLowerCase() + "|character:" + game.character.id;
    return new Promise((resolve) => {
      let db,
        tx,
        settled = false;
      const latest = new Map();
      const timer = setTimeout(() => {
        try {
          tx?.abort();
        } catch {
          /* Already completed. */
        }
        finish();
      }, 3000);
      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        db?.close();
        resolve([...latest.values()]);
      }
      function readCursor() {
        if (!db.objectStoreNames.contains("profileObservations")) return finish();
        tx = db.transaction("profileObservations", "readonly");
        tx.oncomplete = tx.onerror = tx.onabort = finish;
        const store = tx.objectStore("profileObservations");
        if (!store.indexNames.contains("namespace_viewed")) return finish();
        const range = IDBKeyRange.bound([namespace, ""], [namespace, []]);
        const cursor = store.index("namespace_viewed").openCursor(range);
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (settled || !entry) return;
          try {
            const fragment = plannerInviteFragment(game, entry.value, readFragment);
            if (fragment) {
              // The index visits ISO timestamps in order. Refresh the insertion order along with the fields.
              fragment.player = { ...latest.get(fragment.characterId)?.player, ...fragment.player };
              latest.delete(fragment.characterId);
              latest.set(fragment.characterId, fragment);
            }
          } catch {
            /* Skip one malformed old observation. */
          }
          entry.continue();
        };
      }
      Promise.resolve()
        .then(() => idb.databases())
        .then((names) => {
          if (settled || !names.some((entry) => entry.name === dbName)) return finish();
          const open = idb.open(dbName);
          open.onupgradeneeded = () => open.transaction.abort();
          open.onerror = finish;
          open.onsuccess = () => {
            db = open.result;
            if (settled) return db.close();
            try {
              readCursor();
            } catch {
              finish();
            }
          };
        })
        .catch(finish);
    });
  }

  let readerOptions;
  function linkReaderOptions() {
    if (readerOptions) return readerOptions;
    const itemKinds = Object.create(null),
      supplyFields = Object.create(null);
    for (const id of "/items/apple_gummy /items/apple_yogurt /items/attack_coffee /items/blackberry_cake /items/blackberry_donut /items/blueberry_cake /items/blueberry_donut /items/channeling_coffee /items/critical_coffee /items/cupcake /items/defense_coffee /items/donut /items/dragon_fruit_gummy /items/dragon_fruit_yogurt /items/dragon_scale_coffee /items/gummy /items/intelligence_coffee /items/lucky_coffee /items/magic_coffee /items/marsberry_cake /items/marsberry_donut /items/melee_coffee /items/mooberry_cake /items/mooberry_donut /items/orange_gummy /items/orange_yogurt /items/peach_gummy /items/peach_yogurt /items/plum_gummy /items/plum_yogurt /items/ranged_coffee /items/seal_of_attack_speed /items/seal_of_cast_speed /items/seal_of_combat_drop /items/seal_of_critical_rate /items/seal_of_damage /items/seal_of_rare_find /items/seal_of_wisdom /items/spaceberry_cake /items/spaceberry_donut /items/stamina_coffee /items/star_fruit_gummy /items/star_fruit_yogurt /items/strawberry_cake /items/strawberry_donut /items/super_attack_coffee /items/super_defense_coffee /items/super_intelligence_coffee /items/super_magic_coffee /items/super_melee_coffee /items/super_ranged_coffee /items/super_stamina_coffee /items/swiftness_coffee /items/ultra_attack_coffee /items/ultra_defense_coffee /items/ultra_intelligence_coffee /items/ultra_magic_coffee /items/ultra_melee_coffee /items/ultra_ranged_coffee /items/ultra_stamina_coffee /items/wisdom_coffee /items/yogurt".split(
      " "
    ))
      itemKinds[id] = "consumable";
    for (const id of "/items/acrobatic_hood /items/acrobatic_hood_refined /items/advanced_alchemy_charm /items/advanced_attack_charm /items/advanced_brewing_charm /items/advanced_cheesesmithing_charm /items/advanced_cooking_charm /items/advanced_crafting_charm /items/advanced_defense_charm /items/advanced_enhancing_charm /items/advanced_foraging_charm /items/advanced_intelligence_charm /items/advanced_magic_charm /items/advanced_melee_charm /items/advanced_milking_charm /items/advanced_ranged_charm /items/advanced_stamina_charm /items/advanced_tailoring_charm /items/advanced_task_badge /items/advanced_woodcutting_charm /items/alchemists_bottoms /items/alchemists_top /items/anchorbound_plate_body /items/anchorbound_plate_body_refined /items/anchorbound_plate_legs /items/anchorbound_plate_legs_refined /items/arcane_bow /items/arcane_crossbow /items/arcane_fire_staff /items/arcane_nature_staff /items/arcane_shield /items/arcane_water_staff /items/artificer_cape /items/artificer_cape_refined /items/azure_alembic /items/azure_boots /items/azure_brush /items/azure_buckler /items/azure_bulwark /items/azure_chisel /items/azure_enhancer /items/azure_gauntlets /items/azure_hammer /items/azure_hatchet /items/azure_helmet /items/azure_mace /items/azure_needle /items/azure_plate_body /items/azure_plate_legs /items/azure_pot /items/azure_shears /items/azure_spatula /items/azure_spear /items/azure_sword /items/bamboo_boots /items/bamboo_gloves /items/bamboo_hat /items/bamboo_robe_bottoms /items/bamboo_robe_top /items/basic_alchemy_charm /items/basic_attack_charm /items/basic_brewing_charm /items/basic_cheesesmithing_charm /items/basic_cooking_charm /items/basic_crafting_charm /items/basic_defense_charm /items/basic_enhancing_charm /items/basic_foraging_charm /items/basic_intelligence_charm /items/basic_magic_charm /items/basic_melee_charm /items/basic_milking_charm /items/basic_ranged_charm /items/basic_stamina_charm /items/basic_tailoring_charm /items/basic_task_badge /items/basic_woodcutting_charm /items/beast_boots /items/beast_bracers /items/beast_chaps /items/beast_hood /items/beast_tunic /items/birch_bow /items/birch_crossbow /items/birch_fire_staff /items/birch_nature_staff /items/birch_shield /items/birch_water_staff /items/bishops_codex /items/bishops_codex_refined /items/black_bear_shoes /items/blazing_trident /items/blazing_trident_refined /items/blooming_trident /items/blooming_trident_refined /items/brewers_bottoms /items/brewers_top /items/burble_alembic /items/burble_boots /items/burble_brush /items/burble_buckler /items/burble_bulwark /items/burble_chisel /items/burble_enhancer /items/burble_gauntlets /items/burble_hammer /items/burble_hatchet /items/burble_helmet /items/burble_mace /items/burble_needle /items/burble_plate_body /items/burble_plate_legs /items/burble_pot /items/burble_shears /items/burble_spatula /items/burble_spear /items/burble_sword /items/cedar_bow /items/cedar_crossbow /items/cedar_fire_staff /items/cedar_nature_staff /items/cedar_shield /items/cedar_water_staff /items/celestial_alembic /items/celestial_brush /items/celestial_chisel /items/celestial_enhancer /items/celestial_hammer /items/celestial_hatchet /items/celestial_needle /items/celestial_pot /items/celestial_shears /items/celestial_spatula /items/centaur_boots /items/chance_cape /items/chance_cape_refined /items/chaotic_flail /items/chaotic_flail_refined /items/cheese_alembic /items/cheese_boots /items/cheese_brush /items/cheese_buckler /items/cheese_bulwark /items/cheese_chisel /items/cheese_enhancer /items/cheese_gauntlets /items/cheese_hammer /items/cheese_hatchet /items/cheese_helmet /items/cheese_mace /items/cheese_needle /items/cheese_plate_body /items/cheese_plate_legs /items/cheese_pot /items/cheese_shears /items/cheese_spatula /items/cheese_spear /items/cheese_sword /items/cheesemakers_bottoms /items/cheesemakers_top /items/chefs_bottoms /items/chefs_top /items/chimerical_quiver /items/chimerical_quiver_refined /items/chrono_gloves /items/collectors_boots /items/colossus_plate_body /items/colossus_plate_legs /items/corsair_helmet /items/corsair_helmet_refined /items/cotton_boots /items/cotton_gloves /items/cotton_hat /items/cotton_robe_bottoms /items/cotton_robe_top /items/crafters_bottoms /items/crafters_top /items/crimson_alembic /items/crimson_boots /items/crimson_brush /items/crimson_buckler /items/crimson_bulwark /items/crimson_chisel /items/crimson_enhancer /items/crimson_gauntlets /items/crimson_hammer /items/crimson_hatchet /items/crimson_helmet /items/crimson_mace /items/crimson_needle /items/crimson_plate_body /items/crimson_plate_legs /items/crimson_pot /items/crimson_shears /items/crimson_spatula /items/crimson_spear /items/crimson_sword /items/culinary_cape /items/culinary_cape_refined /items/cursed_bow /items/cursed_bow_refined /items/dairyhands_bottoms /items/dairyhands_top /items/demonic_plate_body /items/demonic_plate_legs /items/dodocamel_gauntlets /items/dodocamel_gauntlets_refined /items/dragon_belt /items/earrings_of_armor /items/earrings_of_critical_strike /items/earrings_of_essence_find /items/earrings_of_gathering /items/earrings_of_rare_find /items/earrings_of_regeneration /items/earrings_of_resistance /items/enchanted_cloak /items/enchanted_cloak_refined /items/enchanted_gloves /items/enhancers_bottoms /items/enhancers_top /items/expert_alchemy_charm /items/expert_attack_charm /items/expert_brewing_charm /items/expert_cheesesmithing_charm /items/expert_cooking_charm /items/expert_crafting_charm /items/expert_defense_charm /items/expert_enhancing_charm /items/expert_foraging_charm /items/expert_intelligence_charm /items/expert_magic_charm /items/expert_melee_charm /items/expert_milking_charm /items/expert_ranged_charm /items/expert_stamina_charm /items/expert_tailoring_charm /items/expert_task_badge /items/expert_woodcutting_charm /items/eye_watch /items/fighter_necklace /items/flaming_robe_bottoms /items/flaming_robe_top /items/fluffy_red_hat /items/foragers_bottoms /items/foragers_top /items/frost_staff /items/furious_spear /items/furious_spear_refined /items/gatherer_cape /items/gatherer_cape_refined /items/gator_vest /items/gemini_gloves /items/gemini_gloves_refined /items/giant_pouch /items/ginkgo_bow /items/ginkgo_crossbow /items/ginkgo_fire_staff /items/ginkgo_nature_staff /items/ginkgo_shield /items/ginkgo_water_staff /items/gluttonous_pouch /items/gobo_boomstick /items/gobo_boots /items/gobo_bracers /items/gobo_chaps /items/gobo_defender /items/gobo_hood /items/gobo_shooter /items/gobo_slasher /items/gobo_smasher /items/gobo_stabber /items/gobo_tunic /items/grandmaster_alchemy_charm /items/grandmaster_attack_charm /items/grandmaster_brewing_charm /items/grandmaster_cheesesmithing_charm /items/grandmaster_cooking_charm /items/grandmaster_crafting_charm /items/grandmaster_defense_charm /items/grandmaster_enhancing_charm /items/grandmaster_foraging_charm /items/grandmaster_intelligence_charm /items/grandmaster_magic_charm /items/grandmaster_melee_charm /items/grandmaster_milking_charm /items/grandmaster_ranged_charm /items/grandmaster_stamina_charm /items/grandmaster_tailoring_charm /items/grandmaster_woodcutting_charm /items/granite_bludgeon /items/griffin_bulwark /items/griffin_bulwark_refined /items/griffin_chaps /items/griffin_tunic /items/grizzly_bear_shoes /items/guzzling_pouch /items/holy_alembic /items/holy_boots /items/holy_brush /items/holy_buckler /items/holy_bulwark /items/holy_chisel /items/holy_enhancer /items/holy_gauntlets /items/holy_hammer /items/holy_hatchet /items/holy_helmet /items/holy_mace /items/holy_needle /items/holy_plate_body /items/holy_plate_legs /items/holy_pot /items/holy_shears /items/holy_spatula /items/holy_spear /items/holy_sword /items/icy_robe_bottoms /items/icy_robe_top /items/infernal_battlestaff /items/jackalope_staff /items/knights_aegis /items/knights_aegis_refined /items/kraken_chaps /items/kraken_chaps_refined /items/kraken_tunic /items/kraken_tunic_refined /items/large_pouch /items/linen_boots /items/linen_gloves /items/linen_hat /items/linen_robe_bottoms /items/linen_robe_top /items/lumberjacks_bottoms /items/lumberjacks_top /items/luna_robe_bottoms /items/luna_robe_top /items/maelstrom_plate_body /items/maelstrom_plate_body_refined /items/maelstrom_plate_legs /items/maelstrom_plate_legs_refined /items/magicians_hat /items/magicians_hat_refined /items/magnetic_gloves /items/manticore_shield /items/marine_chaps /items/marine_tunic /items/marksman_bracers /items/marksman_bracers_refined /items/master_alchemy_charm /items/master_attack_charm /items/master_brewing_charm /items/master_cheesesmithing_charm /items/master_cooking_charm /items/master_crafting_charm /items/master_defense_charm /items/master_enhancing_charm /items/master_foraging_charm /items/master_intelligence_charm /items/master_magic_charm /items/master_melee_charm /items/master_milking_charm /items/master_ranged_charm /items/master_stamina_charm /items/master_tailoring_charm /items/master_woodcutting_charm /items/medium_pouch /items/necklace_of_efficiency /items/necklace_of_speed /items/necklace_of_wisdom /items/orions_belt /items/orions_belt_refined /items/orions_shield /items/orions_shield_refined /items/panda_gloves /items/pathbreaker_boots /items/pathbreaker_boots_refined /items/pathfinder_boots /items/pathfinder_boots_refined /items/pathseeker_boots /items/pathseeker_boots_refined /items/philosophers_earrings /items/philosophers_necklace /items/philosophers_ring /items/pincer_gloves /items/polar_bear_shoes /items/purpleheart_bow /items/purpleheart_crossbow /items/purpleheart_fire_staff /items/purpleheart_nature_staff /items/purpleheart_shield /items/purpleheart_water_staff /items/radiant_boots /items/radiant_gloves /items/radiant_hat /items/radiant_robe_bottoms /items/radiant_robe_top /items/rainbow_alembic /items/rainbow_boots /items/rainbow_brush /items/rainbow_buckler /items/rainbow_bulwark /items/rainbow_chisel /items/rainbow_enhancer /items/rainbow_gauntlets /items/rainbow_hammer /items/rainbow_hatchet /items/rainbow_helmet /items/rainbow_mace /items/rainbow_needle /items/rainbow_plate_body /items/rainbow_plate_legs /items/rainbow_pot /items/rainbow_shears /items/rainbow_spatula /items/rainbow_spear /items/rainbow_sword /items/ranger_necklace /items/red_culinary_hat /items/redwood_bow /items/redwood_crossbow /items/redwood_fire_staff /items/redwood_nature_staff /items/redwood_shield /items/redwood_water_staff /items/regal_sword /items/regal_sword_refined /items/reptile_boots /items/reptile_bracers /items/reptile_chaps /items/reptile_hood /items/reptile_tunic /items/revenant_chaps /items/revenant_tunic /items/ring_of_armor /items/ring_of_critical_strike /items/ring_of_essence_find /items/ring_of_gathering /items/ring_of_rare_find /items/ring_of_regeneration /items/ring_of_resistance /items/rippling_trident /items/rippling_trident_refined /items/rough_boots /items/rough_bracers /items/rough_chaps /items/rough_hood /items/rough_tunic /items/royal_fire_robe_bottoms /items/royal_fire_robe_bottoms_refined /items/royal_fire_robe_top /items/royal_fire_robe_top_refined /items/royal_nature_robe_bottoms /items/royal_nature_robe_bottoms_refined /items/royal_nature_robe_top /items/royal_nature_robe_top_refined /items/royal_water_robe_bottoms /items/royal_water_robe_bottoms_refined /items/royal_water_robe_top /items/royal_water_robe_top_refined /items/shoebill_shoes /items/sighted_bracers /items/silk_boots /items/silk_gloves /items/silk_hat /items/silk_robe_bottoms /items/silk_robe_top /items/sinister_cape /items/sinister_cape_refined /items/small_pouch /items/snail_shell_helmet /items/snake_fang_dirk /items/sorcerer_boots /items/soul_hunter_crossbow /items/spiked_bulwark /items/stalactite_spear /items/sundering_crossbow /items/sundering_crossbow_refined /items/tailors_bottoms /items/tailors_top /items/talisman_belt /items/taurus_slasher /items/taurus_slasher_refined /items/tome_of_healing /items/tome_of_the_elements /items/trainee_alchemy_charm /items/trainee_attack_charm /items/trainee_brewing_charm /items/trainee_cheesesmithing_charm /items/trainee_cooking_charm /items/trainee_crafting_charm /items/trainee_defense_charm /items/trainee_enhancing_charm /items/trainee_foraging_charm /items/trainee_intelligence_charm /items/trainee_magic_charm /items/trainee_melee_charm /items/trainee_milking_charm /items/trainee_ranged_charm /items/trainee_stamina_charm /items/trainee_tailoring_charm /items/trainee_woodcutting_charm /items/treant_shield /items/turtle_shell_body /items/turtle_shell_legs /items/umbral_boots /items/umbral_bracers /items/umbral_chaps /items/umbral_hood /items/umbral_tunic /items/vampire_fang_dirk /items/vampiric_bow /items/verdant_alembic /items/verdant_boots /items/verdant_brush /items/verdant_buckler /items/verdant_bulwark /items/verdant_chisel /items/verdant_enhancer /items/verdant_gauntlets /items/verdant_hammer /items/verdant_hatchet /items/verdant_helmet /items/verdant_mace /items/verdant_needle /items/verdant_plate_body /items/verdant_plate_legs /items/verdant_pot /items/verdant_shears /items/verdant_spatula /items/verdant_spear /items/verdant_sword /items/vision_helmet /items/vision_shield /items/watchful_relic /items/werewolf_slasher /items/wizard_necklace /items/wooden_bow /items/wooden_crossbow /items/wooden_fire_staff /items/wooden_nature_staff /items/wooden_shield /items/wooden_water_staff".split(
      " "
    ))
      itemKinds[id] = "equipment";
    for (const id of "/items/apple_gummy /items/apple_yogurt /items/blackberry_cake /items/blackberry_donut /items/blueberry_cake /items/blueberry_donut /items/cupcake /items/donut /items/dragon_fruit_gummy /items/dragon_fruit_yogurt /items/gummy /items/marsberry_cake /items/marsberry_donut /items/mooberry_cake /items/mooberry_donut /items/orange_gummy /items/orange_yogurt /items/peach_gummy /items/peach_yogurt /items/plum_gummy /items/plum_yogurt /items/spaceberry_cake /items/spaceberry_donut /items/star_fruit_gummy /items/star_fruit_yogurt /items/strawberry_cake /items/strawberry_donut /items/yogurt".split(
      " "
    ))
      supplyFields[id] = "food";
    for (const id of "/items/attack_coffee /items/channeling_coffee /items/critical_coffee /items/defense_coffee /items/dragon_scale_coffee /items/intelligence_coffee /items/lucky_coffee /items/magic_coffee /items/melee_coffee /items/ranged_coffee /items/stamina_coffee /items/super_attack_coffee /items/super_defense_coffee /items/super_intelligence_coffee /items/super_magic_coffee /items/super_melee_coffee /items/super_ranged_coffee /items/super_stamina_coffee /items/swiftness_coffee /items/ultra_attack_coffee /items/ultra_defense_coffee /items/ultra_intelligence_coffee /items/ultra_magic_coffee /items/ultra_melee_coffee /items/ultra_ranged_coffee /items/ultra_stamina_coffee /items/wisdom_coffee".split(
      " "
    ))
      supplyFields[id] = "drinks";
    readerOptions = { itemKinds, supplyFields };
    return readerOptions;
  }
  function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortController !== "function") return pageWindow.fetch(url, options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return Promise.resolve(pageWindow.fetch(url, { ...options, signal: controller.signal })).finally(() =>
      clearTimeout(timer)
    );
  }
  globalThis.MwiPlannerViewedFragment = (game, raw, loadout, at) =>
    plannerViewedFragment(game, raw, loadout, at, linkReaderOptions());
  function captureStableLinkGame() {
    const game = findMwiGameState();
    const chosen = new URLSearchParams(location.search).get("characterId");
    const userId = game.character.userID ?? game.character.userId;
    if (
      !["/game", "/game/"].includes(location.pathname) ||
      (chosen && Number(chosen) !== Number(game.character.id)) ||
      (userId && game.state.user?.id && Number(userId) !== Number(game.state.user.id))
    ) {
      throw Error("The selected character is changing");
    }
    const snapshot = capturePlannerCharacterMinimized(undefined, linkReaderOptions().itemKinds, true, game);
    delete snapshot.consumableStock;
    return { game, snapshot };
  }
  globalThis.MwiPlannerCaptureSnapshotSync = function () {
    const { snapshot } = captureStableLinkGame();
    delete snapshot.accountProof;
    return snapshot;
  };
  globalThis.MwiPlannerCaptureForLink = async function () {
    const { game, snapshot } = captureStableLinkGame();
    let teammate;
    try {
      teammate = captureViewedPlannerTeammate(game);
    } catch {
      /* The dialog may have closed. */
    }
    const teammates = teammate ? [teammate] : [];
    let party;
    const partyInfo = plannerPartyInfo(game);
    if (partyInfo !== undefined) {
      const current = plannerCurrentParty(game, partyInfo);
      const ownerKey = (game.host.startsWith("test.") ? "test:" : "live:") + game.character.id;
      const members = current.members.map((row) => {
        const member = {
          characterId: row.characterId,
          name: row.name,
          loadoutId: row.loadoutId,
          expectsSelectedLoadout: row.loadoutId > 0
        };
        if (teammate?.characterId === row.characterId && (!row.name || row.name === teammate.name)) {
          if (teammate.player) member.profile = teammate;
          if (teammate.preset)
            member.loadout = {
              ...teammate,
              selected: row.loadoutId > 0 && Number(teammate.preset.id) === row.loadoutId
            };
        }
        return member;
      });
      party = {
        ownerKey,
        id: current.id,
        observedAt: Date.now(),
        members,
        actionHrid: current.actionHrid,
        difficultyTier: current.difficultyTier
      };
    }
    // The guild reader only returns minimized records belonging to this character.
    try {
      teammates.push(...(pageWindow.__mwiGuildCreditBridge?.viewedForPlanner?.(game.character.id, game) || []));
    } catch {
      /* Optional assistant. */
    }
    const inviteRecords = Promise.resolve()
      .then(() => readPlannerInviteViews(game, pageWindow.indexedDB))
      .catch(() => []);
    if (snapshot.accountProof) {
      try {
        const proofs = await plannerSiblingProofs(game, (url, options) => fetchWithTimeout(url, options, 3000));
        if (Object.keys(proofs).length) snapshot.siblingProofs = proofs;
      } catch {
        /* The current character still has its own proof. */
      }
    }
    return {
      schema: "mwi-planner-sync-v2",
      snapshots: [snapshot],
      teammates: teammates.concat(await inviteRecords),
      party
    };
  };
})();

// ---- src/ui/planner-sidebar-link.js ----
// Keep this module identical across the assistants so each script can run independently.
/* global GM_setClipboard */
(function () {
  "use strict";

  if (
    typeof window === "undefined" ||
    window.top !== window.self ||
    window.location.protocol !== "https:" ||
    !/^(?:(?:www|test)\.)?milkywayidle(?:cn)?\.com$/i.test(window.location?.hostname ?? "")
  )
    return;

  const ownerAttribute = "data-layu-planner-sidebar-owner";
  const linkAttribute = "data-layu-planner-sidebar-link";
  const sidebarSelector = '[class*="NavigationBar_minorNavigationLinks__"]';
  const rowPrefix = "NavigationBar_minorNavigationLink__";
  function createPlannerNetwork(win, preferred = "https://layu.love") {
    const primary = "https://layu.love";
    const backup = "https://layu.shapez.ltd";
    const requested = String(preferred).replace(/\/+$/, "");
    const custom = ![primary, backup].includes(requested);
    let selected = custom ? requested : primary;
    let expires = 0;
    let pending;
    const listeners = new Set();

    function probe() {
      return new Promise((resolve) => {
        let image;
        let timer;
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          win.clearTimeout?.(timer);
          if (image) {
            image.onload = image.onerror = null;
            image.removeAttribute("src");
          }
          resolve(ok);
        };
        try {
          image = new win.Image();
          image.referrerPolicy = "no-referrer";
          image.onload = () => finish(image.naturalWidth > 0);
          image.onerror = () => finish(false);
          timer = win.setTimeout(() => finish(false), 2500);
          image.src = primary + "/favicon.ico?mwi_net=" + Date.now();
        } catch {
          finish(false);
        }
      });
    }

    function resolve() {
      if (custom || Date.now() < expires) return Promise.resolve(selected);
      if (pending) return pending;
      pending = probe().then((ok) => {
        selected = ok ? primary : backup;
        expires = Date.now() + (ok ? 60000 : 15000);
        pending = null;
        for (const listener of listeners) {
          try {
            listener(selected);
          } catch {
            /* A removed sidebar must not block navigation. */
          }
        }
        return selected;
      });
      return pending;
    }

    function watch(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    return {
      resolve,
      watch,
      current: () => selected,
      isFresh: () => custom || Date.now() < expires,
      invalidate: () => {
        expires = 0;
      }
    };
  }
  const network = createPlannerNetwork(window);
  let plannerUrl = network.current() + "/";
  network.watch((origin) => {
    plannerUrl = origin + "/";
    for (const link of document.querySelectorAll("a[" + linkAttribute + "]")) {
      try {
        const target = new URL(link.href);
        if (!["https://layu.love", "https://layu.shapez.ltd"].includes(target.origin)) continue;
        const next = origin + target.pathname + target.search + target.hash;
        if (link.href !== next) link.href = next;
      } catch {
        // Ignore malformed hrefs.
      }
    }
  });

  function readLocale() {
    let savedLocale;
    try {
      savedLocale = window.localStorage.getItem("i18nextLng");
    } catch {
      // The browser may block access to local storage.
    }
    return savedLocale || window.navigator?.language || document.documentElement?.lang || "en";
  }

  function isDesktopClient() {
    return (
      /\b(?:Electron|Valve Steam)\b/i.test(window.navigator?.userAgent || "") ||
      Boolean(window.process?.versions?.electron)
    );
  }

  function copyTextSync(text) {
    try {
      if (typeof GM_setClipboard === "function") {
        GM_setClipboard(text, "text");
        return true;
      }
    } catch {
      // Fall through to DOM and Clipboard API fallbacks.
    }
    let copied = false;
    const prevActive = document.activeElement;
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
      (document.body || document.documentElement)?.appendChild(ta);
      try {
        ta.focus({ preventScroll: true });
      } catch {
        ta.focus();
      }
      ta.select();
      copied = Boolean(document.execCommand?.("copy"));
      ta.remove();
    } catch {
      // Fall through to Clipboard API fallback.
    } finally {
      try {
        if (prevActive && prevActive.isConnected !== false && typeof prevActive.focus === "function") {
          prevActive.focus({ preventScroll: true });
        }
      } catch {
        // Ignore focus restoration errors.
      }
    }
    if (!copied) {
      try {
        if (typeof window.navigator?.clipboard?.writeText === "function") {
          window.navigator.clipboard.writeText(text).catch(() => {});
          return true;
        }
      } catch {
        // Ignore clipboard errors.
      }
    }
    return copied;
  }

  function copySnapshotForExternalBrowser() {
    try {
      const snap = globalThis.MwiPlannerCaptureSnapshotSync?.();
      if (!snap || !(Number(snap.characterId) > 0) || !snap.name) return false;
      return copyTextSync(JSON.stringify(snap));
    } catch {
      return false;
    }
  }

  function flashCopiedHint(link) {
    if (!link) return;
    const locale = readLocale();
    const hint = /^zh-(?:tw|hk|mo|hant)(?:-|$)/i.test(locale)
      ? "已複製，去瀏覽器貼上"
      : /^zh(?:-|$)/i.test(locale)
        ? "已复制，去浏览器粘贴"
        : "Copied, paste in browser";
    const original = link.dataset?.layuOrigText || link.textContent;
    if (link.dataset) link.dataset.layuOrigText = original;
    link.textContent = `${original} (${hint})`;
    window.clearTimeout(Number(link.dataset?.layuHintTimer || 0));
    const timer = window.setTimeout(() => {
      if (link.textContent.includes(hint)) link.textContent = link.dataset?.layuOrigText || original;
      if (link.dataset) delete link.dataset.layuHintTimer;
    }, 4500);
    if (link.dataset) link.dataset.layuHintTimer = String(timer);
  }

  function prepareClipboardFallback(link, route) {
    const copied = copySnapshotForExternalBrowser();
    if (copied && link) {
      link.href = `${plannerUrl}?mwi_entry=${route}&mwi_clip=1#${route}`;
      flashCopiedHint(link);
      window.clearTimeout(Number(link.dataset?.layuClipTimer || 0));
      const clipTimer = window.setTimeout(() => {
        if (link.dataset) delete link.dataset.layuClipTimer;
        if (link.href.includes("mwi_clip=1")) {
          try {
            const target = new URL(link.href);
            target.searchParams.delete("mwi_clip");
            link.href = target.href;
          } catch {
            // Ignore malformed hrefs.
          }
        }
      }, 5000);
      if (link.dataset) link.dataset.layuClipTimer = String(clipTimer);
    }
    return copied;
  }

  // Only a random rendezvous ID appears in the address. The new tab cannot navigate the game tab.
  function openPlanner(route, kind, readPayload) {
    const id = window.crypto.randomUUID();
    let target;
    const tab = window.open("about:blank", "_blank");
    if (!tab) return false;
    tab.opener = null;
    const payload = Promise.resolve()
      .then(readPayload)
      .catch(() => null);
    function stop() {
      window.clearInterval(timer);
      window.removeEventListener("message", ready);
    }
    async function ready(event) {
      if (
        !target ||
        event.origin !== target.origin ||
        event.source !== tab ||
        event.data?.type !== "mwi-planner-ready" ||
        event.data.id !== id
      )
        return;
      stop();
      const data = await payload;
      if (data && !tab.closed) {
        try {
          tab.postMessage({ type: "mwi-planner-delivery", id, kind, payload: data }, target.origin);
        } catch {
          // Ignore closed or unreachable target tab.
        }
      }
    }
    const deadline = Date.now() + 60000;
    const timer = window.setInterval(() => {
      if (tab.closed || Date.now() > deadline) return stop();
      if (target) {
        try {
          tab.postMessage({ type: "mwi-planner-offer", id }, target.origin);
        } catch {
          stop();
        }
      }
    }, 300);
    window.addEventListener("message", ready);
    network
      .resolve()
      .then((origin) => {
        if (tab.closed) return stop();
        target = new URL(origin);
        target.hash = route;
        if (kind === "bundle") target.searchParams.set("mwi_entry", route);
        target.searchParams.set("handoff", id);
        tab.location.replace(target.href);
      })
      .catch(() => stop());
    return true;
  }

  // Each isolated userscript world can launch its own room, even when another owns the sidebar.
  globalThis.MwiPlannerOpenLabyrinthRoom = (room) => openPlanner("simulator", "room", () => room);

  globalThis.MwiPlannerOpenRoomInOptimizer = (room) => openPlanner("labyrinth", "room", () => room);

  async function captureBundle() {
    const bundle = { schema: "mwi-planner-sync-v2", snapshots: [], teammates: [] };
    try {
      const capture = globalThis.MwiPlannerCaptureForLink;
      if (capture) return await capture();
    } catch {
      /* A game in transition may still have a cached snapshot on the planner side. */
    }
    return bundle;
  }

  function start() {
    const root = document.documentElement;
    // The DOM is shared even when the userscript manager gives each script its own sandbox.
    const clickOwner = "data-layu-planner-sidebar-handoff";
    const fallbackOwner = "data-layu-planner-sidebar-clip-fallback";
    if (!root.hasAttribute(fallbackOwner)) {
      root.setAttribute(fallbackOwner, "");
      const ownsHandoff = !root.hasAttribute(clickOwner);
      if (ownsHandoff) root.setAttribute(clickOwner, "");
      network.resolve();
      window.addEventListener("online", () => {
        network.invalidate();
        network.resolve();
      });
      window.addEventListener("focus", () => network.resolve());
      const followNativeLink = (event, link) => {
        if (network.isFresh()) return;
        event.preventDefault();
        network.resolve().then((origin) => {
          try {
            const target = new URL(link.href);
            link.href = origin + target.pathname + target.search + target.hash;
          } catch {
            // Keep existing href if malformed.
          }
          link.click();
        });
      };
      const onLinkClick = (event) => {
        if (!event.isTrusted || event.defaultPrevented || event.button !== (event.type === "auxclick" ? 1 : 0)) return;
        const link = event.target.closest?.(`a[${linkAttribute}]`);
        const route = link?.getAttribute(linkAttribute);
        if (!["labyrinth", "simulator"].includes(route)) return;
        if (isDesktopClient()) {
          if (event.type === "click") {
            prepareClipboardFallback(link, route);
            event.stopImmediatePropagation?.();
          }
          followNativeLink(event, link);
          return;
        }
        if (!ownsHandoff) return;
        if (openPlanner(route, "bundle", captureBundle)) {
          event.preventDefault();
        } else if (event.type === "click") {
          prepareClipboardFallback(link, route);
          followNativeLink(event, link);
        }
      };
      document.addEventListener("click", onLinkClick, true);
      document.addEventListener("auxclick", onLinkClick, true);
    }
    if (root.hasAttribute(ownerAttribute)) {
      if (!root.hasAttribute("data-layu-planner-sidebar-arrival")) {
        root.setAttribute("data-layu-planner-sidebar-arrival", "");
        const linkSel = "a[" + linkAttribute + "]";
        let upgradeQueued = false;
        const upgrade = () => {
          upgradeQueued = false;
          for (const link of root.querySelectorAll(linkSel)) {
            const route = link.getAttribute(linkAttribute);
            if (!["labyrinth", "simulator"].includes(route)) continue;
            if (link.href.includes("mwi_clip=1")) continue;
            const next = plannerUrl + "?mwi_entry=" + route + "#" + route;
            if (link.href !== next) link.href = next;
          }
        };
        const scheduleUpgrade = () => {
          if (upgradeQueued) return;
          upgradeQueued = true;
          if (typeof window.requestAnimationFrame === "function") {
            window.requestAnimationFrame(upgrade);
          } else {
            Promise.resolve().then(upgrade);
          }
        };
        const hasPlannerLink = (nodes) => {
          if (!nodes || !nodes.length) return false;
          for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (node?.nodeType === 1 && (node.matches?.(linkSel) || node.querySelector?.(linkSel))) {
              return true;
            }
          }
          return false;
        };
        new MutationObserver((records) => {
          for (let i = 0; i < records.length; i++) {
            if (hasPlannerLink(records[i].addedNodes) || hasPlannerLink(records[i].removedNodes)) {
              scheduleUpgrade();
              return;
            }
          }
        }).observe(root, { childList: true, subtree: true });
        upgrade();
      }
      return;
    }
    root.setAttribute("data-layu-planner-sidebar-arrival", "");
    root.setAttribute(ownerAttribute, "");

    let sidebar;
    const entries = ["labyrinth", "simulator"].map((route) => {
      const link = document.createElement("a");
      link.setAttribute(linkAttribute, route);
      link.href = `${plannerUrl}?mwi_entry=${route}#${route}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.style.cssText = "color:#ffadc9;text-decoration:none;overflow-wrap:anywhere";
      return link;
    });
    const [labyrinth, simulator] = entries;

    let lastLocale = "";
    function localize() {
      const locale = readLocale();
      if (locale === lastLocale) return;
      lastLocale = locale;
      const [hint, ...names] = /^zh-(?:tw|hk|mo|hant)(?:-|$)/i.test(locale)
        ? ["在新分頁開啟", "迷宮配裝優化 LAYU", "超級戰鬥模擬器 LAYU"]
        : /^zh(?:-|$)/i.test(locale)
          ? ["在新标签页打开", "迷宫配装优化 LAYU", "超级战斗模拟器 LAYU"]
          : ["opens in a new tab", "Labyrinth Gear Optimizer LAYU", "Super Combat Simulator LAYU"];
      entries.forEach((link, index) => {
        const name = names[index];
        if (link.dataset) link.dataset.layuOrigText = name;
        if (!link.dataset?.layuHintTimer && link.textContent !== name) {
          link.textContent = name;
        }
        const ariaLabel = `${name} (${hint})`;
        if (link.getAttribute?.("aria-label") !== ariaLabel) {
          link.setAttribute("aria-label", ariaLabel);
        }
      });
    }

    const isOwnEntry = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      return Boolean(el && entries.some((entry) => entry === el || entry.contains?.(el)));
    };
    const localeObserver = new MutationObserver((records) => {
      if (records.every((record) => isOwnEntry(record.target))) return;
      localize();
    });

    let observingRoot = false;
    const sidebarObserver = new MutationObserver((records) => {
      if (!sidebar?.isConnected || records.some((record) => record.target === sidebar)) mount();
    });

    function watchSidebar() {
      if (sidebar?.isConnected) {
        if (observingRoot) {
          sidebarObserver.disconnect();
          observingRoot = false;
        } else {
          sidebarObserver.disconnect();
        }
        sidebarObserver.observe(sidebar, { childList: true });
        for (let ancestor = sidebar.parentElement; ancestor; ancestor = ancestor.parentElement) {
          sidebarObserver.observe(ancestor, { childList: true });
        }
      } else if (!observingRoot) {
        sidebarObserver.disconnect();
        sidebarObserver.observe(root, { childList: true, subtree: true });
        observingRoot = true;
      }
    }

    function mount() {
      const nextSidebar = sidebar?.isConnected ? sidebar : document.querySelector(sidebarSelector);
      if (nextSidebar !== sidebar) {
        localeObserver.disconnect();
        if (nextSidebar) localeObserver.observe(nextSidebar, { characterData: true, childList: true, subtree: true });
        sidebar = nextSidebar;
        watchSidebar();
      }
      if (!sidebar) return;

      for (const row of sidebar.children) {
        if (row.hasAttribute(linkAttribute)) continue;
        const rowClass = [...row.classList].find((name) => name.startsWith(rowPrefix));
        if (!rowClass) continue;

        localize();
        for (const link of entries) {
          if (link.className !== rowClass) link.className = rowClass;
        }
        // Third-party tools may prepend their own rows after this module starts.
        if (sidebar.firstElementChild !== labyrinth) sidebar.prepend(labyrinth);
        if (labyrinth.nextElementSibling !== simulator) labyrinth.after(simulator);
        return;
      }
    }

    watchSidebar();
    mount();
  }

  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();

// ---- src/userscript.js ----
(function startUserscript(root) {
  "use strict";

  const app = root.MWIGuildInviteTracker;
  if (!app || root.__MWIGuildInviteTrackerStarted) return;
  Object.defineProperty(root, "__MWIGuildInviteTrackerStarted", { value: true });

  const repository = app.storage.createRepository();
  const tracker = app.contextTracker.createContextTracker();
  const updateChecker = app.releaseInfo.createChecker();
  let identity = null;
  let namespace = null;
  let panel = null;
  let sidebar = null;
  let currentData = { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] };
  let currentLeaderboard = null;
  let currentGuilds = null;
  let observer = null;
  let protocolChain = Promise.resolve();
  let destroyed = false;
  let rosterCapturePending = false;
  const importTargets = new WeakMap();
  const queuedActions = [];
  const DECORATION_REGIONS = ["leaderboard", "chat", "social", "roster"];
  const dirtyRegions = new Set();
  let dataDirty = false;
  let sentInviteNames = new Set();
  let discoveryPlayers = null;
  let discoveryKeys = new Set();
  let discoveryNames = new Map();
  let discoveryAnnouncementNames = new Set();
  let discoveryIronCowKeys = new Set();
  const DECORATION_RELEVANT_SELECTOR = [
    "table",
    '[class*="ChatMessage_chatMessage__"]',
    '[class*="ChatMessage_name__"]'
  ].join(",");
  const OWN_DECORATION_SELECTOR = ".mwi-git-guild-marker, .mwi-git-invite-age, .mwi-git-panel, .mwi-git-leaderboard-filter-toggle";
  const i18n = app.localization.createI18n();
  const preferenceStore = app.displayPreferences.createStore(root.localStorage, app.config.settingsKey);
  let displayPreferences = preferenceStore.load();

  function openPlayerProfile(name) {
    tracker.consume({ kind: "profile_target_selected", name, source: "unknown", at: new Date().toISOString() });
    return app.profileNavigation.open(name, app.bridge.requestProfile);
  }

  function captureProfileTarget(event) {
    const target = app.chatDecorations.profileTargetFromEvent(event);
    if (target) tracker.consume({ kind: "profile_target_selected", ...target, at: new Date().toISOString() });
  }

  let silentQueries = null;

  function queryPendingProfile(name) {
    silentQueries ||= app.profileNavigation.createSilentQueries((playerName) => {
      const normalizedName = app.core.normalizeName(playerName);
      const fromChat = currentData.players.some((player) => player.normalizedName === normalizedName &&
        player.firstChatSeenAt && app.core.isDiscoveryChannel(player.firstChatChannel));
      tracker.consume({ kind: "profile_target_selected", name: playerName,
        source: fromChat ? "chat" : "unknown", at: new Date().toISOString() });
      try {
        return app.bridge.requestProfile(playerName);
      } finally {
        // The synchronous outgoing bridge consumes the target. Clear it when
        // sending fails too, so a later native query cannot inherit this source.
        tracker.consume({ kind: "profile_target_selected", name: playerName, source: "unknown", at: new Date().toISOString() });
      }
    });
    return silentQueries.query(name);
  }

  function openProfileFromMarker(name) {
    const opened = app.profileNavigation.openDirect(name, app.bridge.requestProfile);
    if (!opened) panel?.toast(i18n.t("profileQueryUnavailable"));
    return opened;
  }

  const decorationScheduler = app.scheduler.frameScheduler(() => {
    const regions = new Set(dirtyRegions);
    dirtyRegions.clear();
    if (regions.has("leaderboard")) app.leaderboardDecorations.decorate(
      currentData, i18n, identity, displayPreferences.leaderboard, currentLeaderboard
    );
    if (regions.has("chat")) app.chatDecorations.decorate(
      currentData, i18n, identity, displayPreferences.chat, openProfileFromMarker, displayPreferences.chatUnqueriedOnly
    );
    if (regions.has("social")) app.socialDecorations.decorate(currentData, i18n, identity, displayPreferences.social, openProfileFromMarker);
    if (regions.has("roster")) {
      captureGuildRoster();
      app.guildRosterDecorations.decorate(currentData, i18n);
    }
  });

  function captureGuildRoster() {
    if (!namespace || destroyed || rosterCapturePending) return;
    const readings = app.guildRosterObserver.collect(currentData);
    if (!readings.some((reading) => app.guildRosterObserver.observationFor(reading, currentData))) return;
    const targetNamespace = namespace;
    let succeeded = false;
    rosterCapturePending = true;
    protocolChain = protocolChain.then(async () => {
      if (destroyed || namespace !== targetNamespace) return;
      const records = [];
      for (const reading of readings) {
        const record = app.guildRosterObserver.observationFor(reading, currentData);
        if (record) records.push(record);
      }
      if (!records.length) {
        succeeded = true;
        return;
      }
      if (typeof repository.recordObservations === "function") {
        await repository.recordObservations(targetNamespace, records);
      } else {
        for (const record of records) await repository.recordObservation(targetNamespace, record.player, record.observation);
      }
      dataDirty = true;
      succeeded = true;
    }).catch((error) => console.error("[邀请助手] Failed to observe guild roster", error))
      .finally(async () => {
        try {
          if (!destroyed && dataDirty) await refresh();
        } finally {
          rosterCapturePending = false;
          if (!destroyed && succeeded) requestDecorations(["roster"]);
        }
      });
  }

  function requestDecorations(regions = DECORATION_REGIONS) {
    for (const region of regions) dirtyRegions.add(region);
    if (dirtyRegions.size) decorationScheduler.request();
  }

  const VISIBILITY_STYLE_PATTERN = /(?:^|;)\s*(?:display|visibility)\s*:/i;

  function ownDecorationNode(node) {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    return Boolean(element?.closest?.(OWN_DECORATION_SELECTOR));
  }

  function markDecorationNode(node, visitedTables, descendants = false) {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    if (!element || ownDecorationNode(element)) return;
    if (element.closest?.('[class*="ChatMessage_chatMessage__"], [class*="ChatMessage_name__"]')) dirtyRegions.add("chat");
    const table = element.closest?.("table");
    if (table && !visitedTables.has(table)) {
      visitedTables.add(table);
      let recognized = false;
      for (const [region, matches] of [
        ["leaderboard", app.leaderboardDecorations.isLeaderboardTable],
        ["social", app.socialDecorations.isSocialTable],
        ["roster", app.guildRosterDecorations.isGuildRosterTable]
      ]) {
        if (matches(table)) {
          dirtyRegions.add(region);
          recognized = true;
        }
      }
      // A partially replaced header can no longer identify the previous table,
      // while unrelated tables (market/combat) with intact headers and no
      // markers do not affect our decorated regions.
      if (!recognized) {
        const hasHeader = Boolean(table.tHead?.rows?.[0]?.cells?.length);
        const insideHeader = Boolean(element.closest?.("thead"));
        const hasDecorations = Boolean(table.querySelector?.(".mwi-git-guild-marker, .mwi-git-invite-age"));
        if (!hasHeader || insideHeader || hasDecorations) {
          for (const region of ["leaderboard", "social", "roster"]) dirtyRegions.add(region);
        }
      }
    }
    if (descendants) {
      for (const child of element.querySelectorAll?.(DECORATION_RELEVANT_SELECTOR) || []) markDecorationNode(child, visitedTables);
    }
  }

  function allOwnNodes(added, removed) {
    const total = (added?.length || 0) + (removed?.length || 0);
    if (!total) return false;
    for (let i = 0; i < (added?.length || 0); i += 1) if (!ownDecorationNode(added[i])) return false;
    for (let i = 0; i < (removed?.length || 0); i += 1) if (!ownDecorationNode(removed[i])) return false;
    return true;
  }

  function scheduleMutations(mutations) {
    const visitedTables = new Set();
    for (const mutation of mutations) {
      let visibilityChanged = false;
      if (mutation.type === "attributes") {
        const nextValue = mutation.target.getAttribute?.(mutation.attributeName);
        if (mutation.oldValue === nextValue) continue;
        if (mutation.attributeName === "style") {
          if (!VISIBILITY_STYLE_PATTERN.test(mutation.oldValue || "") && !VISIBILITY_STYLE_PATTERN.test(nextValue || "")) {
            continue;
          }
          visibilityChanged = true;
        } else if (mutation.attributeName === "hidden" || mutation.attributeName === "aria-hidden") {
          visibilityChanged = true;
        } else if (mutation.attributeName === "class") {
          visibilityChanged = mutation.target !== root.document.body && mutation.target !== root.document.documentElement;
        }
      }
      const added = mutation.addedNodes;
      const removed = mutation.removedNodes;
      if (allOwnNodes(added, removed)) continue;
      markDecorationNode(mutation.target, visitedTables, visibilityChanged);
      for (let i = 0; i < (added?.length || 0); i += 1) markDecorationNode(added[i], visitedTables, true);
      for (let i = 0; i < (removed?.length || 0); i += 1) markDecorationNode(removed[i], visitedTables, true);
    }
    requestDecorations([]);
  }

  async function refresh(force = false) {
    if (force) await refreshGuildDirectory();
    const previous = currentData;
    if (!namespace) {
      currentData = { players: [], profileObservations: [], inviteEvents: [], leaderboardCaptures: [], leaderboardEntries: [] };
    } else {
      currentData = await repository.snapshot(namespace, { reuse: true, force });
    }
    dataDirty = false;
    if (currentData === previous) return currentData;
    if (currentData.inviteEvents !== previous.inviteEvents) sentInviteNames = new Set((currentData.inviteEvents || [])
      .filter((event) => event.outcome === "sent").map((event) => event.normalizedName));
    panel?.setData(currentData);
    requestDecorations();
    if (namespace && identity) app.localSync?.onSnapshot?.({ identity, namespace, data: currentData });
    return currentData;
  }

  async function refreshGuildDirectory() {
    currentGuilds = await repository.guildDirectory(root.location.hostname);
    panel?.setGuildDirectory(currentGuilds);
    if (currentGuilds?.length) app.localSync?.onGuildDirectory?.({ hostname: root.location.hostname, guilds: currentGuilds });
    return currentGuilds;
  }

  async function handleDetectedInvite(action) {
    if (!namespace || !action.character?.name) return;
    const normalized = app.core.normalizeName(action.character.name);
    if (sentInviteNames.has(normalized)) return;
    const detectedAt = action.detectedAt;
    const player = {
      ...app.core.playerFromInvite(action.character.name, detectedAt),
      characterId: app.core.nullableNumber(action.character.characterId),
      playerKey: app.core.playerKey(action.character.characterId, action.character.name)
    };
    const invite = {
      ...app.core.makeInviteEvent(action.character.name, detectedAt, identity, null),
      id: `detected:${identity?.guildId || "guild"}:${action.character.characterId || normalized}`,
      playerKey: player.playerKey,
      attemptedAt: null,
      confirmedAt: null,
      detectedAt,
      outcome: "sent",
      correlation: "guild_characters_updated"
    };
    await repository.recordInvite(namespace, player, invite);
    sentInviteNames.add(normalized);
    dataDirty = true;
  }

  async function processAction(action) {
    if (action.type === "record_guild_leaderboard") {
      await repository.recordGuildLeaderboard(root.location.hostname, action.leaderboard);
      await refreshGuildDirectory();
      return;
    }
    if (action.type === "identity") {
      const nextNamespace = repository.namespaceFor(action.identity);
      if (namespace !== nextNamespace && dataDirty) await refresh();
      const changedNamespace = namespace !== nextNamespace;
      identity = action.identity;
      namespace = nextNamespace;
      if (changedNamespace) await refresh();
      panel?.setIdentity(identity);
      try {
        root.localStorage.setItem(app.config.lastIdentityKey, JSON.stringify(identity));
      } catch (_error) {
        // Identity persistence is only a diagnostic convenience.
      }
      const waiting = queuedActions.splice(0);
      for (const queued of waiting) await processAction(queued);
      requestDecorations();
      return;
    }
    if (!namespace) {
      if (queuedActions.length < 100 && !["profile_timeout"].includes(action.type)) queuedActions.push(action);
      return;
    }
    if (action.type === "discover_players") {
      if (discoveryPlayers !== currentData.players) {
        discoveryPlayers = currentData.players;
        discoveryKeys = new Set();
        discoveryNames = new Map();
        discoveryAnnouncementNames = new Set();
        discoveryIronCowKeys = new Set();
        for (const player of discoveryPlayers) {
          if (!player.lastViewedAt && !(player.firstChatSeenAt && app.core.isDiscoveryChannel(player.firstChatChannel))) continue;
          discoveryKeys.add(player.playerKey);
          if (player.ironCowChatSeenAt) {
            discoveryIronCowKeys.add(player.playerKey);
            discoveryIronCowKeys.add(app.core.playerKey(null, player.currentName));
          }
          if (player.systemAnnouncementSeenAt || player.lastViewedAt || player.profileNotFoundAt) {
            discoveryAnnouncementNames.add(player.normalizedName);
          }
          if (!discoveryNames.has(player.normalizedName)) discoveryNames.set(player.normalizedName, new Set());
          discoveryNames.get(player.normalizedName).add(player.characterId);
        }
      }
      const candidates = new Map();
      for (const entry of action.players || []) {
        const player = app.core.playerFromDiscovery(entry, action.observedAt);
        if (!player || player.normalizedName === app.core.normalizeName(identity?.characterName)) continue;
        // A history batch may contain speech before or after an announcement.
        // Merge both so deduplication never drops the priority or character ID.
        candidates.set(player.normalizedName, app.core.mergePlayer(candidates.get(player.normalizedName), player));
      }
      const players = [];
      for (const player of candidates.values()) {
        const ids = discoveryNames.get(player.normalizedName);
        const known = discoveryKeys.has(player.playerKey) || (ids &&
          (player.characterId == null || ids.has(null) || ids.has(player.characterId)));
        // Backfill new identity evidence once, including already-viewed players.
        const newIronCow = player.ironCowChatSeenAt && !discoveryIronCowKeys.has(player.playerKey);
        if (known && !newIronCow && (!player.systemAnnouncementSeenAt || discoveryAnnouncementNames.has(player.normalizedName))) continue;
        players.push(player);
      }
      if (players.length) {
        await repository.upsertPlayers(namespace, players);
        dataDirty = true;
      }
      return;
    }
    if (action.type === "record_profile_not_found") {
      await repository.upsertPlayers(namespace, [action.player]);
      dataDirty = true;
      return;
    }
    if (action.type === "record_observation") {
      await repository.recordObservation(namespace, action.player, action.observation);
      dataDirty = true;
      return;
    }
    if (action.type === "record_leaderboard") {
      await repository.recordLeaderboard(namespace, action.players, action.capture, action.entries);
      dataDirty = true;
      return;
    }
    if (action.type === "sync_guild_members") {
      const players = action.characters
        .map((character) => app.core.playerFromGuildMember(character, action.identity, action.observedAt))
        .filter((player) => player.currentName);
      if (!players.length) return;
      await repository.upsertPlayers(namespace, players);
      dataDirty = true;
      return;
    }
    if (action.type === "record_invite") {
      await repository.recordInvite(namespace, action.player, action.invite);
      if (action.invite.outcome === "sent") sentInviteNames.add(action.invite.normalizedName);
      dataDirty = true;
      return;
    }
    if (action.type === "update_invite") {
      await repository.updateInvite(namespace, action.invite);
      if (action.invite.outcome === "sent") sentInviteNames.add(action.invite.normalizedName);
      dataDirty = true;
      return;
    }
    if (action.type === "detected_invite") {
      await handleDetectedInvite(action);
    }
  }

  async function processActions(actions) {
    try {
      for (const action of actions) {
        if (action.type !== "leaderboard") await processAction(action);
      }
    } finally {
      // Publish committed actions even if a later write in this message fails.
      if (dataDirty) await refresh();
    }
  }

  function handleBridge(event) {
    const domainEvent = app.gameProtocol.toDomainEvent(event.detail);
    if (!domainEvent) return;
    silentQueries?.consume(domainEvent);
    const actions = tracker.consume(domainEvent);
    // UI context must follow the socket immediately, even while an earlier
    // snapshot is still being persisted. Never replay stale UI actions later.
    for (const action of actions) {
      if (action.type !== "leaderboard") continue;
      currentLeaderboard = action.leaderboard
        ? { ...action.leaderboard, pending: action.pending === true }
        : null;
      requestDecorations(["leaderboard"]);
    }
    if (!actions.some((action) => action.type !== "leaderboard")) return;
    protocolChain = protocolChain
      .then(() => processActions(actions))
      .catch((error) => console.error("[邀请助手] Failed to process game event", error));
  }

  root.addEventListener(app.config.bridgeEvent, handleBridge);
  for (const type of ["click", "contextmenu", "keydown"]) root.addEventListener(type, captureProfileTarget, true);
  app.bridge.inject();

  function syncGameLanguage() {
    const nextLanguage = app.localization.detectLanguage();
    if (nextLanguage === i18n.language) return false;
    const viewState = panel?.viewState() || {};
    i18n.setLanguage(nextLanguage);
    if (!panel) return true;
    const previousPanel = panel;
    panel = app.panelShell.createPanel(controller, i18n, viewState);
    panel.mount();
    panel.setIdentity(identity);
    panel.setData(currentData);
    panel.setGuildDirectory(currentGuilds);
    if (sidebar) sidebar.replacePanel(panel);
    else {
      sidebar = app.sidebarIntegration.createController({ panel, i18n });
      sidebar.start();
    }
    previousPanel.destroy();
    if (viewState.open) sidebar.open();
    requestDecorations();
    return true;
  }

  const controller = {
    refresh() {
      const pending = protocolChain.then(() => refresh(true));
      protocolChain = pending.catch((error) => console.error("[邀请助手] Failed to refresh", error));
      return pending;
    },
    checkUpdate: (force) => updateChecker.latest(force),
    setDisplayPreferences(next) {
      displayPreferences = preferenceStore.save(next);
      requestDecorations();
      return { ...displayPreferences };
    },
    queryProfile: queryPendingProfile,
    openProfile(name) {
      return openPlayerProfile(name);
    },
    async exportGuildDirectory() {
      await protocolChain;
      const guilds = await refreshGuildDirectory();
      const data = app.importExport.createGuildDirectoryExport(guilds, root.location.hostname);
      app.importExport.downloadText(
        `${JSON.stringify(data, null, 2)}\n`,
        `mwi-guild-directory-${app.importExport.cleanFilename(root.location.hostname)}-${data.exportedAt.slice(0, 10)}.json`
      );
    },
    async exportJson() {
      if (!identity || !namespace) return panel?.toast(i18n.t("waitIdentity"));
      const backup = await app.importExport.createBackup(await repository.snapshot(namespace), identity);
      app.importExport.downloadText(
        app.importExport.serializeBackup(backup),
        app.importExport.backupFilename(identity)
      );
    },
    async exportCsv() {
      if (!identity || !namespace) return panel?.toast(i18n.t("waitIdentity"));
      const data = await repository.snapshot(namespace);
      const exports = app.importExport.createCsvExports(data);
      const base = app.importExport.backupFilename(identity, "csv").replace(/\.csv$/, "");
      app.importExport.downloadText(exports.players, `${base}-players.csv`, "text/csv;charset=utf-8");
      root.setTimeout(() => app.importExport.downloadText(exports.profileObservations, `${base}-profile-observations.csv`, "text/csv;charset=utf-8"), 100);
      root.setTimeout(() => app.importExport.downloadText(exports.inviteEvents, `${base}-invite-events.csv`, "text/csv;charset=utf-8"), 200);
      root.setTimeout(() => app.importExport.downloadText(exports.leaderboardCaptures, `${base}-leaderboard-captures.csv`, "text/csv;charset=utf-8"), 300);
      root.setTimeout(() => app.importExport.downloadText(exports.leaderboardEntries, `${base}-leaderboard-entries.csv`, "text/csv;charset=utf-8"), 400);
    },
    async prepareImport(text) {
      await protocolChain;
      if (!identity || !namespace) throw new Error("identity_unavailable");
      const targetNamespace = namespace;
      const source = { ...identity };
      const backup = await app.importExport.parseImportText(text, source);
      const preview = app.importExport.previewImport(await repository.snapshot(targetNamespace), backup, source);
      importTargets.set(backup, targetNamespace);
      return { backup, preview };
    },
    applyImport(backup, strategy) {
      const pending = protocolChain.then(async () => {
        if (!identity || !namespace || importTargets.get(backup) !== namespace) throw new Error("maintenance_changed");
        if (backup.importKind === "social" && strategy === "replace") throw new Error("invalid_strategy");
        if (!["replace", "merge", "add"].includes(strategy)) throw new Error("invalid_strategy");
        const targetNamespace = namespace;
        const source = { ...identity };
        const current = await repository.snapshot(targetNamespace);
        const merged = app.importExport.mergeSnapshots(current, backup.data, strategy);
        if (strategy !== "add") {
          const automaticBackup = await app.importExport.createBackup(current, source);
          app.importExport.downloadText(app.importExport.serializeBackup(automaticBackup),
            app.importExport.backupFilename(source).replace(".json", `-before-${strategy}.json`));
        }
        await repository.replaceSnapshot(targetNamespace, merged.data, current);
        await refresh();
        return merged.report;
      });
      protocolChain = pending.catch((error) => console.error("[邀请助手] Import failed", error));
      return pending;
    },
    async prepareMaintenance() {
      await protocolChain;
      if (!identity || !namespace) throw new Error("identity_unavailable");
      const targetNamespace = namespace;
      const source = { ...identity };
      const snapshot = await repository.snapshot(targetNamespace);
      const backup = await app.importExport.createBackup(snapshot, source);
      const result = app.dataQuality.compactSnapshot(snapshot);
      return { namespace: targetNamespace, source, checksum: backup.checksum?.value, report: result.report };
    },
    applyMaintenance(prepared) {
      const pending = protocolChain.then(async () => {
        if (!prepared.checksum || namespace !== prepared.namespace) throw new Error("maintenance_changed");
        const current = await repository.snapshot(prepared.namespace);
        const backup = await app.importExport.createBackup(current, prepared.source);
        if (backup.checksum?.value !== prepared.checksum) throw new Error("maintenance_changed");
        const result = app.dataQuality.compactSnapshot(current);
        if (!result.report.removedObservations && !result.report.removedInvites) return result.report;
        app.importExport.downloadText(app.importExport.serializeBackup(backup),
          app.importExport.backupFilename(prepared.source).replace(".json", "-before-cleanup.json"));
        await repository.replaceSnapshot(prepared.namespace, result.data, current);
        await refresh();
        return result.report;
      });
      protocolChain = pending.catch((error) => console.error("[邀请助手] Cleanup failed", error));
      return pending;
    },
    clear() {
      const pending = protocolChain.then(async () => {
        if (namespace) await repository.clearNamespace(namespace);
      });
      protocolChain = pending.catch((error) => console.error("[邀请助手] Failed to clear records", error));
      return pending;
    },
    deletePlayer(key) {
      const pending = protocolChain.then(async () => {
        if (namespace && key) await repository.deletePlayer(namespace, key);
      });
      protocolChain = pending.catch((error) => console.error("[邀请助手] Failed to delete player", error));
      return pending;
    }
  };

  function mount() {
    if (destroyed || !root.document.body || panel) return;
    panel = app.panelShell.createPanel(controller, i18n, { displayPreferences });
    panel.mount();
    panel.setIdentity(identity);
    panel.setData(currentData);
    panel.setGuildDirectory(currentGuilds);
    sidebar = app.sidebarIntegration.createController({ panel, i18n });
    sidebar.start();
    observer = new MutationObserver(scheduleMutations);
    observer.observe(root.document.body, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeOldValue: true,
      attributeFilter: ["src", "href", "xlink:href", "hidden", "style", "class", "aria-hidden"]
    });
    requestDecorations();
  }

  if (root.document.body) mount();
  else root.document.addEventListener("DOMContentLoaded", mount, { once: true });

  const expiryTimer = root.setInterval(() => {
    if (typeof tracker.hasPending === "function" && !tracker.hasPending()) return;
    const actions = tracker.expire();
    if (!actions.length) return;
    protocolChain = protocolChain
      .then(() => processActions(actions))
      .catch((error) => console.error("[邀请助手] Failed to expire pending events", error));
  }, 1000);
  const languageTimer = root.setInterval(syncGameLanguage, 1000);
  const relativeTimeTimer = root.setInterval(() => requestDecorations(), 60_000);
  const resizeHandler = () => requestDecorations(["leaderboard"]);
  root.addEventListener("resize", resizeHandler, { passive: true });
  root.visualViewport?.addEventListener?.("resize", resizeHandler, { passive: true });

  app.runtime = Object.freeze({
    controller,
    tracker,
    repository,
    get identity() { return identity; },
    get namespace() { return namespace; },
    async destroy() {
      destroyed = true;
      root.document.removeEventListener?.("DOMContentLoaded", mount);
      root.clearInterval(expiryTimer);
      root.clearInterval(languageTimer);
      root.clearInterval(relativeTimeTimer);
      root.removeEventListener(app.config.bridgeEvent, handleBridge);
      for (const type of ["click", "contextmenu", "keydown"]) root.removeEventListener(type, captureProfileTarget, true);
      root.removeEventListener("resize", resizeHandler);
      root.visualViewport?.removeEventListener?.("resize", resizeHandler);
      observer?.disconnect();
      silentQueries?.destroy();
      decorationScheduler.destroy();
      app.tooltip.hide();
      app.tooltip.destroy?.();
      app.leaderboardDecorations.clear();
      app.chatDecorations.clear();
      app.chatDecorations.clearFilter();
      app.socialDecorations.clear();
      app.guildRosterDecorations.clear();
      sidebar?.destroy();
      panel?.destroy();
      app.localSync?.destroy?.();
      await protocolChain;
      await repository.close();
    }
  });
})(globalThis);
