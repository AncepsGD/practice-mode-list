const LOCAL_KEY = "pml_edit_data";

const LEVEL_METRIC_SCHEMA = Object.freeze({

  tps: Object.freeze({ unit: "ticks/second", minimum: 1, maximum: 10000 }),
  length: Object.freeze({ unit: "seconds", minimum: 1, maximum: 86400 }),
  precision: Object.freeze({ unit: "precision", minimum: 0, maximum: Number.MAX_VALUE }),
  iaPerSecond: Object.freeze({ unit: "input activity/second", minimum: 0, maximum: 10000 }),
});

const LADDER_TAG_KEYS = Object.freeze([
  "counters",
  "snaps",
  "alignments",
  "bossfight",
  "swifts",
  "tpsswitches",
  "spam",
  "timings",
  "flow",
  "memory",
  "chokepoints",
]);

function normalizeLadderTags(tags) {
  if (!Array.isArray(tags)) return [];
  const normalizedTags = new Set(tags.map(tag => (
    String(tag ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "")
  )));
  return LADDER_TAG_KEYS.filter(tag => normalizedTags.has(tag));
}

function getLadderTagFeatures(level) {
  const tags = new Set(normalizeLadderTags(level?.tags));
  return LADDER_TAG_KEYS.map(tag => tags.has(tag) ? 1 : 0);
}

function parseLevelMetric(value, schema) {
  const numericValue = schema.unit === "seconds"
    ? (parseTimeToSeconds(value) ?? Number(value))
    : Number(value);
  if (!Number.isFinite(numericValue) || numericValue < schema.minimum || numericValue > schema.maximum) return null;
  return numericValue;
}

function assignTiers(levelsList) {
  if (!Array.isArray(levelsList) || !levelsList.length) return;
  const markers = [];
  const seenTiers = new Set();

  levelsList.forEach((level, index) => {
    const tier = String(level.tier || level.tierName || "").trim();
    if (tier && !seenTiers.has(tier.toLowerCase())) {
      seenTiers.add(tier.toLowerCase());
      markers.push({ index, tier });
    }
  });

  markers.forEach((marker, markerIndex) => {
    const end = markerIndex + 1 < markers.length ? markers[markerIndex + 1].index : levelsList.length;
    for (let index = marker.index; index < end; index += 1) {
      levelsList[index].tier = marker.tier;
    }
  });
}

function fetchData(url, options = {}) {
  return fetch(url, options);
}

function loadLevelsJson() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  return fetchData("data/levels.json", { signal: controller.signal })
    .then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then(data => {
      if (!Array.isArray(data)) throw new TypeError("levels.json must contain a JSON array");
      return data;
    })
    .catch((err) => {
      const saved = localStorage.getItem(LOCAL_KEY);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (_) {

        }
      }
      console.error("Failed to load levels.json for ladder view", err);
      return [];
    })
    .finally(() => clearTimeout(timeout));
}

function loadLadderData() {
  const loadJson = (url, fallback) => fetchData(url)
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json().then(data => {
        if (!Array.isArray(data)) throw new TypeError(`${url} must contain a JSON array`);
        return data;
      });
    })
    .catch(error => {
      console.error(`Failed to load ${url}`, error);
      return fallback;
    });

  const loadText = (url, fallback) => fetchData(url, { cache: "no-cache" })
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    })
    .catch(error => {
      console.error(`Failed to load ${url}`, error);
      return fallback;
    });

  return Promise.all([
    loadJson("data/levels.json", []),
    loadJson("data/verifications.json", []),
    loadJson("data/timeline.json", []),
    loadText("data/secret.txt", ""),
  ]).then(([verified, verifications, timelineLevels, estimatedText]) => {
    if (typeof window !== "undefined") {
      window.timelineLevels = Array.isArray(timelineLevels) ? timelineLevels : [];
    }
    return {
      verified: Array.isArray(verified) ? verified : [],
      verifications: Array.isArray(verifications) ? verifications : [],
      timelineLevels: Array.isArray(timelineLevels) ? timelineLevels : [],
      estimatedNames: parseEstimatedDifficultyList(estimatedText),
    };
  });
}

function parseEstimatedDifficultyList(text) {
  if (typeof text !== "string") return [];
  return text
    .split(/\r?\n/)
    .map(name => name.trim())
    .filter(Boolean);
}

function normalizeLadderName(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function getLadderIdentityKeys(item) {
  const id = String(item?.id || item?.levelId || "").trim();
  const name = normalizeLadderName(item?.name || item?.levelName);
  return { id, name };
}

function buildVerifiedIdentityIndex(verifiedLevels) {
  const ids = new Set();
  const names = new Set();
  (Array.isArray(verifiedLevels) ? verifiedLevels : []).forEach(level => {
    const identity = getLadderIdentityKeys(level);
    if (identity.id) ids.add(identity.id);
    if (identity.name) names.add(identity.name);
  });
  return { ids, names };
}

function isVerifiedLevel(item, verifiedIdentity) {
  const identity = getLadderIdentityKeys(item);
  return (identity.id && verifiedIdentity.ids.has(identity.id))
    || (identity.name && verifiedIdentity.names.has(identity.name));
}

function getTierDifficultyMultiplier(level) {
  const tierMultipliers = {
    empyrean: 2.5,
    ethereal: 2.35,
    celestial: 2.225,
    novice: 0.72,
    intermediate: 0.86,
    advanced: 1.0,
    insane: 1.18,
    legendary: 1.38,
    master: 1.6,
    divine: 1.84,
    transcendent: 2.1,
  };
  const tier = String(level?.tier || "").trim().toLowerCase();
  return tierMultipliers[tier] || 1;
}

function getIaPerSecondDifficultyMultiplier(level, calibrationLevels = []) {
  const iaPerSecond = Number(level?.iaPerSecond);
  if (!level?.isUnverified || !Number.isFinite(iaPerSecond) || iaPerSecond <= 0) return 1;
  const neighbors = getNearestCalibrationNeighbors(level, calibrationLevels, "iaPerSecond");
  const baseline = weightedMedian(neighbors.map(neighbor => ({
    value: neighbor.level.iaPerSecond,
    weight: neighbor.weight,
  })));
  return baseline && baseline > 0 ? clamp(iaPerSecond / baseline, 0.7, 1.8) : 1;
}

function getLengthDifficultyMultiplier(level, calibrationLevels = []) {
  const length = Number(level?.length);
  if (!level?.isUnverified || !Number.isFinite(length) || length <= 0 || !Array.isArray(calibrationLevels)) return 1;
  const neighbors = getNearestCalibrationNeighbors(level, calibrationLevels, "length");
  const baseline = weightedMedian(neighbors.map(neighbor => ({
    value: neighbor.level.length,
    weight: neighbor.weight,
  })));
  return baseline && baseline > 0 ? clamp(length / baseline, 0.7, 1.8) : 1;
}

const nearestCalibrationCache = new WeakMap();
const calibrationProfileCache = new WeakMap();
const calibrationTimeProfileCache = new WeakMap();
const estimatedDifficultyAnchorCache = new WeakMap();
const CALIBRATION_NUMERIC_FIELDS = Object.freeze(["length", "tps", "iaPerSecond"]);

function getCalibrationProfile(calibrationLevels) {
  let profile = calibrationProfileCache.get(calibrationLevels);
  if (profile) return profile;

  let maxRank = 1;
  const candidates = calibrationLevels.map(level => {
    const rank = Number(level?.modelRank || level?._difficultyRank || level?.rank) || 0;
    maxRank = Math.max(maxRank, rank);
    return {
      level,
      rank,
      length: Number(level?.length),
      precision: Number(level?.precision),
      tps: Number(level?.tps),
      iaPerSecond: Number(level?.iaPerSecond),
      tier: String(level?.tier || "").trim().toLowerCase(),
      tags: new Set(normalizeLadderTags(level?.tags)),
      victorCount: Array.isArray(level?.victors)
        ? level.victors.length
        : Number(level?.victorCount),
    };
  });
  const rankScale = Math.max(maxRank - 1, 1);
  candidates.forEach(candidate => {
    candidate.rankFraction = Number.isFinite(candidate.rank) && candidate.rank > 0
      ? clamp((candidate.rank - 1) / rankScale, 0, 1)
      : null;
  });
  profile = { candidates, rankScale };
  calibrationProfileCache.set(calibrationLevels, profile);
  return profile;
}

function getCalibrationRankFraction(level, calibrationLevels) {
  const rank = Number(level?.modelRank || level?._difficultyRank || level?.rank);
  if (!Number.isFinite(rank) || rank <= 0) return null;
  return clamp((rank - 1) / getCalibrationProfile(calibrationLevels).rankScale, 0, 1);
}

function getNearestCalibrationNeighbors(level, calibrationLevels, excludedField = null) {
  if (!Array.isArray(calibrationLevels) || !calibrationLevels.length) return [];
  let byLevel = nearestCalibrationCache.get(calibrationLevels);
  if (!byLevel) {
    byLevel = new WeakMap();
    nearestCalibrationCache.set(calibrationLevels, byLevel);
  }
  let byField = byLevel.get(level);
  if (!byField) {
    byField = new Map();
    byLevel.set(level, byField);
  }
  if (byField.has(excludedField)) return byField.get(excludedField);

  const profile = getCalibrationProfile(calibrationLevels);
  const targetRankValue = Number(level?.modelRank || level?._difficultyRank || level?.rank);
  const targetRank = Number.isFinite(targetRankValue) && targetRankValue > 0
    ? clamp((targetRankValue - 1) / profile.rankScale, 0, 1)
    : null;
  const targetValues = {
    length: Number(level?.length),
    precision: Number(level?.precision),
    tps: Number(level?.tps),
    iaPerSecond: Number(level?.iaPerSecond),
  };
  const targetTier = String(level?.tier || "").trim().toLowerCase();
  const targetVictorCount = Array.isArray(level?.victors)
    ? level.victors.length
    : Number(level?.victorCount);
  const targetTags = new Set(normalizeLadderTags(level?.tags));
  const neighbors = [];

  for (const candidate of profile.candidates) {
    if (!candidate.level || candidate.level === level
      || (excludedField !== null && !(Number(candidate.level[excludedField]) > 0))) continue;

    let distance = targetRank === null
      ? 0.5
      : Math.abs(targetRank - (candidate.rankFraction ?? 0.5)) * 2;
    let comparableSignals = targetRank === null ? 0 : 1;

    for (const field of CALIBRATION_NUMERIC_FIELDS) {
      if (field === excludedField) continue;
      const targetValue = targetValues[field];
      const candidateValue = candidate[field];
      if (Number.isFinite(targetValue) && targetValue > 0
        && Number.isFinite(candidateValue) && candidateValue > 0) {
        distance += Math.abs(Math.log(targetValue / candidateValue)) * 0.35;
        comparableSignals++;
      }
    }

    if (candidate.level.is2Player !== level.is2Player) distance += 0.45;
    if (candidate.tier !== targetTier) distance += 0.08;
    if (targetTags.size || candidate.tags.size) {
      let sharedTagCount = 0;
      targetTags.forEach(tag => {
        if (candidate.tags.has(tag)) sharedTagCount++;
      });
      const unionSize = targetTags.size + candidate.tags.size - sharedTagCount;
      distance += (1 - sharedTagCount / unionSize) * 0.35;
      comparableSignals++;
    }
    if (Number.isFinite(targetVictorCount) && Number.isFinite(candidate.victorCount)) {
      distance += Math.abs(Math.log((1 + targetVictorCount) / (1 + candidate.victorCount))) * 0.2;
      comparableSignals++;
    }

    neighbors.push({
      level: candidate.level,
      weight: 1 / Math.pow(0.2 + distance, 2),
      comparableSignals,
      distance,
    });
  }

  neighbors.sort((a, b) => a.distance - b.distance);
  const result = neighbors.slice(0, 12).filter(neighbor => neighbor.comparableSignals > 0);
  byField.set(excludedField, result);
  return result;
}

function weightedMedian(values) {
  const usable = (Array.isArray(values) ? values : [])
    .filter(item => Number.isFinite(Number(item?.value)) && Number(item.value) > 0)
    .map(item => ({ value: Number(item.value), weight: Math.max(Number(item.weight) || 0, 0) }))
    .sort((a, b) => a.value - b.value);
  if (!usable.length) return null;

  const totalWeight = usable.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) return usable[Math.floor(usable.length / 2)].value;
  let accumulated = 0;
  for (const item of usable) {
    accumulated += item.weight;
    if (accumulated >= totalWeight / 2) return item.value;
  }
  return usable[usable.length - 1].value;
}

function getEstimatedMainListRank(level, calibrationLevels = []) {
  if (!level?.isUnverified || !Array.isArray(calibrationLevels) || calibrationLevels.length <= 1) return null;

  const explicitEstimatedRank = Number(level?._difficultyRank);
  const fallbackEstimatedRank = Number(level?.modelRank ?? level?.rank);
  const estimatedRank = Number.isFinite(explicitEstimatedRank) && explicitEstimatedRank > 0
    ? explicitEstimatedRank
    : (Number.isFinite(fallbackEstimatedRank) && fallbackEstimatedRank > 0 ? fallbackEstimatedRank : null);
  const estimatedListSize = Number(level?._estimatedRankMax)
    || Math.max(2, Number(level?.rank) || 2)
    || 0;
  if (!Number.isFinite(estimatedRank) || estimatedRank <= 0
    || !Number.isFinite(estimatedListSize) || estimatedListSize <= 1) return null;
  const normalizedRank = (estimatedRank - 1) / (estimatedListSize - 1);
  return Math.round(1 + normalizedRank * (calibrationLevels.length - 1));
}

function getTierEstimatedRankRange(level, calibrationLevels = [], estimatedListSize = 0) {
  if (!level?.isUnverified || !Array.isArray(calibrationLevels) || calibrationLevels.length < 2) return null;

  const tier = String(level.tier || level.tierName || "").trim().toLowerCase();
  const fallbackRank = Number(level?.rank);
  const fallbackListSize = Math.max(
    2,
    Number.isFinite(estimatedListSize) && estimatedListSize > 1 ? estimatedListSize : 0,
    Number.isFinite(fallbackRank) ? fallbackRank : 0,
  );

  if (tier && tier !== "pending") {
    const tierRanks = calibrationLevels
      .filter(candidate => String(candidate?.tier || candidate?.tierName || "").trim().toLowerCase() === tier)
      .map(candidate => Number(candidate?.modelRank || candidate?._difficultyRank || candidate?.rank))
      .filter(rank => Number.isFinite(rank) && rank > 0);
    if (tierRanks.length) {
      const tierRange = {
        min: Math.min(...tierRanks),
        max: Math.max(...tierRanks),
      };
      const prediction = typeof LadderUtils !== "undefined"
        && typeof LadderUtils.getEstimatedRankRange === "function"
        ? LadderUtils.getEstimatedRankRange(
          level,
          calibrationLevels,
          [],
        )
        : null;
      return {
        ...tierRange,
        ...(Number.isFinite(prediction?.estimatedRank)
          ? { estimatedRank: clamp(prediction.estimatedRank, tierRange.min, tierRange.max) }
          : {}),
      };
    }
  }

  if (Number.isFinite(fallbackRank) && fallbackRank > 0 && Number.isFinite(fallbackListSize) && fallbackListSize > 1) {
    return {
      min: Math.max(1, Math.min(fallbackListSize, fallbackRank)),
      max: Math.max(1, Math.min(fallbackListSize, fallbackRank)),
    };
  }

  if (!tier) {
    const prediction = typeof LadderUtils !== "undefined"
      && typeof LadderUtils.getEstimatedRankRange === "function"
      ? LadderUtils.getEstimatedRankRange(level, calibrationLevels, [])
      : null;
    if (Number.isFinite(prediction?.estimatedRank)) return prediction;
  }

  return null;
}

function buildEstimatedDifficultyAnchors(calibrationLevels, estimatedNames) {
  if (!Array.isArray(calibrationLevels) || !Array.isArray(estimatedNames)) return [];

  let byEstimatedNames = estimatedDifficultyAnchorCache.get(calibrationLevels);
  if (!byEstimatedNames) {
    byEstimatedNames = new WeakMap();
    estimatedDifficultyAnchorCache.set(calibrationLevels, byEstimatedNames);
  }
  const cached = byEstimatedNames.get(estimatedNames);
  if (cached) return cached;

  const estimatedRanks = new Map();
  estimatedNames.forEach((name, index) => {
    const key = normalizeLadderName(name);
    if (key && !estimatedRanks.has(key)) estimatedRanks.set(key, index + 1);
  });

  const anchors = calibrationLevels
    .map(level => ({
      estimatedRank: estimatedRanks.get(normalizeLadderName(level.name)),
      points: Number(level.points),
    }))
    .filter(anchor => Number.isFinite(anchor.estimatedRank) && Number.isFinite(anchor.points))
    .sort((a, b) => a.estimatedRank - b.estimatedRank)
    .filter((anchor, index, anchors) => index === 0 || anchor.estimatedRank !== anchors[index - 1].estimatedRank);
  byEstimatedNames.set(estimatedNames, anchors);
  return anchors;
}

function interpolateDifficultyPoints(level, calibrationLevels, estimatedNames) {
  const estimatedRank = Number(level?._difficultyRank);
  const estimatedListSize = Number(level?._estimatedRankMax);
  if (!level?.isUnverified || !Number.isFinite(estimatedRank) || estimatedRank <= 0
    || !Number.isFinite(estimatedListSize) || estimatedListSize <= 1) return null;

  const anchors = buildEstimatedDifficultyAnchors(calibrationLevels, estimatedNames);
  if (anchors.length < 2) return null;

  let left = anchors[0];
  let right = anchors[anchors.length - 1];
  for (let index = 1; index < anchors.length; index++) {
    if (anchors[index].estimatedRank >= estimatedRank) {
      right = anchors[index];
      left = anchors[index - 1];
      break;
    }
  }

  if (estimatedRank <= anchors[0].estimatedRank) {
    left = anchors[0];
    right = anchors[1];
  } else if (estimatedRank >= anchors[anchors.length - 1].estimatedRank) {
    left = anchors[anchors.length - 2];
    right = anchors[anchors.length - 1];
  }

  const span = right.estimatedRank - left.estimatedRank;
  if (span <= 0) return left.points;
  const ratio = (estimatedRank - left.estimatedRank) / span;
  return clamp(left.points + (right.points - left.points) * ratio, 10, 360);
}

const CALIBRATION_TIER_SCORES = {
  empyrean: 8.5,
  ethereal: 8,
  celestial: 7.5,
  novice: 0,
  intermediate: 1,
  advanced: 2,
  insane: 3,
  legendary: 4,
  master: 5,
  divine: 6,
  transcendent: 7,
};

function getUnverifiedSourceConfidence(level) {
  if (!level?.isUnverified) return 1;

  const hasValue = value => value !== null && value !== undefined && String(value).trim() !== "";
  const countFrom = (collectionFields, countFields) => {
    const collectionCount = collectionFields
      .filter(field => Array.isArray(level?.[field]))
      .reduce((count, field) => Math.max(count, level[field].length), 0);
    const numericCount = countFields
      .map(field => Number(level?.[field]))
      .find(value => Number.isFinite(value) && value >= 0);
    return Math.max(collectionCount, numericCount || 0);
  };

  const evidenceScore = (
    (hasValue(level.id || level.levelId) ? 0.12 : 0)
    + (hasValue(level.creators || level.creator) ? 0.1 : 0)
    + (hasValue(level.showcaseVideo || level.showcaseVideoUrl) ? 0.12 : 0)
    + (hasValue(level.precision) ? 0.12 : 0)
    + (hasValue(level.iaPerSecond ?? level.inputActivityPerSecond) ? 0.12 : 0)
    + (hasValue(level.length) ? 0.1 : 0)
    + (hasValue(level.tps) ? 0.12 : 0)
    + clamp(countFrom(["submissions", "verificationSubmissions"], [
      "submissionCount",
      "submissionsCount",
      "independentSubmissions",
    ]) / 3, 0, 1) * 0.16
    + clamp((Array.isArray(level.victors)
      ? level.victors.length
      : Number(level.recordedClearCount || level.clearCount || level.completionCount || level.victorCount) || 0) / 3, 0, 1) * 0.16
  );

  return clamp(evidenceScore, 0.25, 1);
}

function getUnverifiedFallbackPoints(level, calibrationLevels = [], estimatedNames = []) {
  if (!level?.isUnverified) return null;

  const estimatedListSize = Number(level?._estimatedRankMax)
    || (Array.isArray(estimatedNames) ? estimatedNames.length : 0)
    || (Array.isArray(calibrationLevels) ? calibrationLevels.length : 0)
    || 50;
  const fallbackMaxRank = Math.max(2, estimatedListSize);
  const rankedValues = [
    Number(level?.rank),
    Number(level?._difficultyRank),
    Number(level?.modelRank),
  ].filter(value => Number.isFinite(value) && value > 0);
  const fallbackRank = rankedValues.length
    ? Math.max(1, Math.min(fallbackMaxRank, rankedValues[0]))
    : Math.max(1, Math.min(fallbackMaxRank, Math.ceil(fallbackMaxRank * 0.8)));

  const basePoints = calculatePoints(fallbackRank, fallbackMaxRank);
  return clamp(basePoints * getUnverifiedMetadataPointMultiplier(level, calibrationLevels), 10, 360);
}

function prepareUnverifiedData(verifications, estimatedNames, verifiedLevels = []) {
  const estimatedRanks = new Map();
  const verifiedIdentity = buildVerifiedIdentityIndex(verifiedLevels);
  (Array.isArray(estimatedNames) ? estimatedNames : []).forEach((name, index) => {
    const key = normalizeLadderName(name);
    if (key && !estimatedRanks.has(key)) estimatedRanks.set(key, index + 1);
  });

  const seenNames = new Set();
  return (Array.isArray(verifications) ? verifications : [])
    .filter(item => item && (item.name || item.levelName || item.id))
    .filter(item => !isVerifiedLevel(item, verifiedIdentity))
    .map((item, index) => ({
      item,
      name: String(item.name || item.levelName || "").trim(),
    }))
    .filter(({ name }) => {
      const key = normalizeLadderName(name);
      if (!key || seenNames.has(key)) return false;
      seenNames.add(key);
      return true;
    })
    .map(({ item, name }, index) => {
      const key = normalizeLadderName(name);
      return {
        ...item,
        name,
          rank: Number.isFinite(Number(item.rank)) && Number(item.rank) > 0 ? Number(item.rank) : null,
        _difficultyRank: estimatedRanks.get(key)
          || null,
        _estimatedRankMax: Array.isArray(estimatedNames) ? estimatedNames.length : null,
        _ladderSource: "unverified",
      };
    });
}

function prepareFullSecretData(verifications, estimatedNames, verifiedLevels = []) {
  const verificationByName = new Map();
  (Array.isArray(verifications) ? verifications : []).forEach(item => {
    const key = normalizeLadderName(item?.name || item?.levelName);
    if (key && !verificationByName.has(key)) verificationByName.set(key, item);
  });

  const secretNames = [];
  const seenNames = new Set();
  (Array.isArray(estimatedNames) ? estimatedNames : []).forEach(name => {
    const key = normalizeLadderName(name);
    if (!key || seenNames.has(key)) return;
    seenNames.add(key);
    const metadata = verificationByName.get(key);
    secretNames.push(metadata ? { ...metadata, name: String(name).trim() } : { name: String(name).trim() });
  });

  return prepareUnverifiedData(secretNames, estimatedNames, verifiedLevels);
}

const preparedUnverifiedCache = new WeakMap();

function getPreparedUnverifiedData(verifications, estimatedNames, verifiedLevels, useFullSecretList) {
  if (!Array.isArray(verifications) || !Array.isArray(estimatedNames) || !Array.isArray(verifiedLevels)) {
    return useFullSecretList
      ? prepareFullSecretData(verifications, estimatedNames, verifiedLevels)
      : prepareUnverifiedData(verifications, estimatedNames, verifiedLevels);
  }

  let byEstimatedNames = preparedUnverifiedCache.get(verifications);
  if (!byEstimatedNames) {
    byEstimatedNames = new WeakMap();
    preparedUnverifiedCache.set(verifications, byEstimatedNames);
  }

  let byVerifiedLevels = byEstimatedNames.get(estimatedNames);
  if (!byVerifiedLevels) {
    byVerifiedLevels = new WeakMap();
    byEstimatedNames.set(estimatedNames, byVerifiedLevels);
  }

  let cached = byVerifiedLevels.get(verifiedLevels);
  if (!cached) {
    cached = {
      standard: prepareUnverifiedData(verifications, estimatedNames, verifiedLevels),
    };
    byVerifiedLevels.set(verifiedLevels, cached);
  }

  if (!useFullSecretList) return cached.standard;
  if (!cached.full) {
    cached.full = prepareFullSecretData(verifications, estimatedNames, verifiedLevels);
  }
  return cached.full;
}

function mergeLadderData(verified, verifications, estimatedNames, includeUnverified, useFullSecretList) {
  if (!includeUnverified) return verified;

  const verifiedItems = Array.isArray(verified) ? verified : [];
  const verifiedIdentity = buildVerifiedIdentityIndex(verifiedItems);
  const existingIds = verifiedIdentity.ids;
  const existingNames = verifiedIdentity.names;
  const maxVerifiedRank = Math.max(...verifiedItems.map(item => Number(item?.rank) || 0), 0);
  const supplemental = (useFullSecretList
    ? prepareFullSecretData(verifications, estimatedNames, verifiedItems)
    : prepareUnverifiedData(verifications, estimatedNames, verifiedItems))
    .filter(item => {
      const id = String(item.id || item.levelId || "").trim();
      const name = normalizeLadderName(item.name || item.levelName);
      if ((id && existingIds.has(id)) || (name && existingNames.has(name))) return false;
      if (id) existingIds.add(id);
      if (name) existingNames.add(name);
      return true;
    })
    ;

  return [...verifiedItems, ...supplemental];
}

function processRawData(data, options = {}) {
  const preserveDistinctIds = options.preserveDistinctIds === true;
  const rawLevels = data
    .filter(item => item.name)
    .map(item => {
      const victors = (item.victors || []).map(v => {
        const time = v.time || "";
        const attempts = Number(v.attempts) || null;
        return {
          name: v.name || "",
          date: v.date || "",
          time,
          seconds: parseTimeToSeconds(time),
          attempts,
          videoUrl: v.video || "",
        };
      });
      return {
        rank: item._ladderSource === "unverified"
          ? (Number.isFinite(Number(item.rank)) && Number(item.rank) > 0 ? Number(item.rank) : null)
          : item.rank,
        modelRank: null,
        _difficultyRank: item._ladderSource === "unverified"
          ? item._difficultyRank
          : item._difficultyRank || item.rank,
        _estimatedRankMax: item._estimatedRankMax || null,
        rankRange: item.rankRange || item.estimatedRankRange || null,
        _hasEstimatedRank: Number.isFinite(Number(item._difficultyRank)) && Number(item._difficultyRank) > 0,
        name: item.name,
        id: item.id,
        variantOf: item.variantOf || "",
        packs: Array.isArray(item.packs) ? [...item.packs] : [],
        scoringBaseline: item.scoringBaseline,
        tps: parseLevelMetric(item.tps ?? item.TPS, LEVEL_METRIC_SCHEMA.tps),
        precision: parseLevelMetric(item.precision ?? item.Precision, LEVEL_METRIC_SCHEMA.precision),
        length: parseLevelMetric(item.length ?? item.levelLength, LEVEL_METRIC_SCHEMA.length),
        iaPerSecond: parseLevelMetric(item.iaPerSecond ?? item.inputActivityPerSecond, LEVEL_METRIC_SCHEMA.iaPerSecond),
        metricUnits: {
          tps: LEVEL_METRIC_SCHEMA.tps.unit,
          length: LEVEL_METRIC_SCHEMA.length.unit,
          precision: LEVEL_METRIC_SCHEMA.precision.unit,
          iaPerSecond: LEVEL_METRIC_SCHEMA.iaPerSecond.unit,
        },
        tier: item.tier || item.tierName || "",
        ratio: typeof item.ratio === "string" ? item.ratio.trim() : "",
        tags: normalizeLadderTags(item.tags),
        creators: item.creators || item.creator || item.author || "",
        showcaseVideo: item.showcaseVideo || item.showcaseVideoUrl || item.video || "",
        submissions: Array.isArray(item.submissions)
          ? item.submissions
          : Array.isArray(item.verificationSubmissions)
            ? item.verificationSubmissions
            : [],
        submissionCount: item.submissionCount ?? item.submissionsCount ?? item.independentSubmissions ?? null,
        recordedClearCount: item.recordedClearCount ?? item.clearCount ?? item.completionCount ?? item.victorCount ?? null,
        sourceConfidence: Number.isFinite(Number(item.sourceConfidence))
          ? clamp(Number(item.sourceConfidence), 0, 1)
          : null,
        points: 0,
        victors,
        creator: item.creators,
        is2Player: Boolean(
          (Array.isArray(item.tags) && item.tags.some(tag => String(tag).trim().toUpperCase() === "2P")) ||
          item.twoPlayer === true ||
          item.twoPlayer === "2 Player" ||
          item.twoPlayer === "2P" ||
          item.twoPlayer === "true" ||
          item.is2Player === true
        ),
        isUnverified: item._ladderSource === "unverified",
      };
    });

  const uniqueLevels = [];
  const seenNames = new Set();
  rawLevels.forEach(level => {
    const nameKey = String(level.name || "").trim().toLowerCase();
    if (!preserveDistinctIds && nameKey && seenNames.has(nameKey)) return;
    if (nameKey) seenNames.add(nameKey);
    uniqueLevels.push(level);
  });

  assignTiers(uniqueLevels.filter(level => !level.isUnverified));

  const estimatedListSize = Array.isArray(options.estimatedNames) ? options.estimatedNames.length : 0;
  const verifiedLevels = uniqueLevels.filter(level => !level.isUnverified);
  const variantContext = VariantUtils.assignRanklessRanks(verifiedLevels);
  const calibrationLevels = Array.isArray(options.calibrationLevels) ? options.calibrationLevels : [];
  const calibrationRelations = VariantUtils.getVariantRelations(calibrationLevels);
  const calibrationRankCount = calibrationLevels.length
    ? calibrationLevels.filter(level => !calibrationRelations.parentByVariant.has(level)).length
    : variantContext.rankedLevels.length;
  const unverifiedRankMax = Math.max(
    0,
    ...uniqueLevels
      .filter(level => level.isUnverified)
      .map(level => Number(level._difficultyRank || level.rank) || 0),
  );
  const maxRank = Math.max(variantContext.rankedLevels.length, estimatedListSize, unverifiedRankMax, 1);
  uniqueLevels.forEach(level => {
    if (!level.isUnverified) return;
    const tierRange = getTierEstimatedRankRange(level, options.calibrationLevels, estimatedListSize);
    const fallbackRank = Number(level?.rank);
    const hasFallbackRank = Number.isFinite(fallbackRank) && fallbackRank > 0;
    if (!tierRange && !hasFallbackRank) return;

    level._tierEstimatedRankRange = tierRange;
    level._tierPrimaryRank = tierRange?.estimatedRank
      ?? (tierRange ? Math.round((tierRange.min + tierRange.max) / 2) : fallbackRank);
    level._difficultyRank = level._difficultyRank || level._tierPrimaryRank || fallbackRank;
    level._estimatedRankMax = Math.max(
      Number(level?._estimatedRankMax) || 0,
      ...options.calibrationLevels.map(candidate => (
        Number(candidate?.modelRank || candidate?._difficultyRank || candidate?.rank) || 0
      )),
      Number(level?.rank) || 0,
      estimatedListSize,
      1,
    );
    level._hasEstimatedRank = true;
  });

  uniqueLevels.forEach(l => {
    const hasRankCalibration = l.isUnverified && calibrationRankCount > 1;
    const calibratedRank = hasRankCalibration
      ? (Number.isFinite(Number(l._tierPrimaryRank))
        ? Number(l._tierPrimaryRank)
        : getEstimatedMainListRank(l, calibrationLevels))
      : null;
    const variantParent = variantContext.parentByVariant.get(l);
    const effectiveRank = variantParent?.displayRank ?? l.displayRank;
    const rankPoints = calculatePoints(
      calibratedRank || effectiveRank || l._difficultyRank || l.rank,
      hasRankCalibration ? calibrationRankCount : maxRank,
    );
    l.modelRank = calibratedRank || effectiveRank || l.rank || l._difficultyRank || 0;
    l.tierEstimatedRankRange = l._tierEstimatedRankRange || null;
    const anchorPoints = l.isUnverified
      ? interpolateDifficultyPoints(l, calibrationLevels, options.estimatedNames)
      : null;
    const rankBasedPoints = Number.isFinite(Number(l._tierPrimaryRank))
      ? rankPoints
      : (anchorPoints ?? rankPoints);
    if (l.isUnverified) {
      l.metadataPointMultiplier = getUnverifiedMetadataPointMultiplier(l, calibrationLevels);
      const fallbackPoints = getUnverifiedFallbackPoints(l, calibrationLevels, options.estimatedNames);
      const effectiveBasePoints = Number.isFinite(Number(rankBasedPoints)) && rankBasedPoints > 0
        ? rankBasedPoints
        : (Number.isFinite(Number(fallbackPoints)) ? fallbackPoints : 10);
      l.points = clamp(effectiveBasePoints * l.metadataPointMultiplier, 10, 360);
    } else {
      l.points = rankBasedPoints;
    }
  });

  uniqueLevels.forEach(level => {
    let minTimeSec = null;
    let minAttempts = null;
    let wrTimeObj = null;
    let wrAttemptsObj = null;

    const victorTimes = level.victors
      .map(v => v.seconds)
      .filter(t => t !== null && t > 0);
    const victorAttempts = level.victors
      .map(v => Number(v.attempts))
      .filter(a => Number.isFinite(a) && a > 0);

    level.avgVictorTime = victorTimes.length ? trimmedMean(victorTimes) : null;
    level.avgVictorAttempts = getRobustAttemptBaseline(victorAttempts);

    level.victors.forEach(v => {
      const sec = v.seconds;
      if (sec !== null && (minTimeSec === null || sec < minTimeSec)) {
        minTimeSec = sec;
        wrTimeObj = { name: v.name, time: v.time };
      }
      if (v.attempts !== null && v.attempts > 0 && (minAttempts === null || v.attempts < minAttempts)) {
        minAttempts = v.attempts;
        wrAttemptsObj = { name: v.name, attempts: v.attempts };
      }
    });

    level.wrTime = wrTimeObj;
    level.wrAttempts = wrAttemptsObj;
  });

  return uniqueLevels;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function trimmedMean(arr, trimFraction = 0.1) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * trimFraction);
  const end = sorted.length - trimCount;
  const source = trimCount < end ? sorted.slice(trimCount, end) : sorted;
  return source.reduce((a, b) => a + b, 0) / source.length;
}

function median(arr) {
  if (!Array.isArray(arr) || !arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function getRobustAttemptStats(values) {
  const usable = (Array.isArray(values) ? values : [])
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0);
  if (!usable.length) return null;

  const sorted = [...usable].sort((a, b) => a - b);
  const lowerHalf = sorted.slice(0, Math.ceil(sorted.length / 2));
  const upperHalf = sorted.slice(Math.floor(sorted.length / 2));
  const q1 = median(lowerHalf) ?? sorted[0];
  const q3 = median(upperHalf) ?? sorted[sorted.length - 1];
  const attemptMedian = median(sorted) ?? sorted[0];
  const iqr = Math.max(0, q3 - q1);
  const upperFence = sorted.length <= 2 && sorted[sorted.length - 1] > sorted[0] * 3
    ? sorted[0] * 3
    : iqr > 0
    ? Math.min(q3 + 1.5 * iqr, attemptMedian * 2.5)
    : attemptMedian * 2.5;
  const lowerFence = Math.max(1, q1 - 1.5 * iqr);
  const winsorized = usable.map(value => clamp(value, lowerFence, upperFence));
  const nonOutlierValues = usable.filter(value => value <= upperFence);

  return {
    values: usable,
    winsorized,
    median: median(nonOutlierValues) ?? median(winsorized) ?? attemptMedian,
    upperFence,
  };
}

function getRobustAttemptBaseline(values) {
  return getRobustAttemptStats(values)?.median ?? null;
}

function geometricMean(arr) {
  if (!arr.length) return null;
  const logSum = arr.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(logSum / arr.length);
}

function formatHours(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return "0h 0m 0s";

  const totalSeconds = Math.max(0, Math.round(hours * 3600));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;

  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0) parts.push(`${m}m`);
  if (s > 0 || (h === 0 && m === 0)) parts.push(`${s}s`);

  return parts.join(" ");
}

function formatSkillMultiplier(skill) {
  if (!Number.isFinite(skill) || skill <= 0) return "N/A";
  const percent = Math.round(skill * 100);
  return `${percent}% of average`;
}

function formatSkillPercent(skill) {
  if (!Number.isFinite(skill) || skill <= 0) return "N/A";
  return `${Math.round(skill * 100)}%`;
}

function classifySkill(skill) {
  if (skill >= 1.25) return "Elite";
  if (skill >= 1) return "Above average";
  if (skill >= 0.9) return "Average";
  return "Below average";
}

function describeSkillRelative(skill) {
  if (skill >= 1) {
    const pct = Math.round((skill - 1) * 100);
    return pct > 0 ? `Compared to average victor: ${pct}% above average` : "Compared to average victor: on par";
  }

  const pct = Math.round((1 - skill) * 100);
  return `Compared to average victor: ${pct}% below average`;
}

function buildTimeModelFeatures(level) {
  const victorTimes = level.victors
    .map(v => v.seconds)
    .filter(t => t !== null && t > 0);
  const victorAttempts = level.victors
    .map(v => v.attempts)
    .filter(a => Number.isFinite(a) && a > 0);

  return {
    points: level.points || 0,
    rank: level.modelRank || level.rank || 0,
    victorCount: level.victors.length,
    avgVictorTime: victorTimes.length ? trimmedMean(victorTimes) : null,
    avgVictorAttempts: getRobustAttemptBaseline(victorAttempts),
    hasWrTime: level.wrTime ? 1 : 0,
    hasWrAttempts: level.wrAttempts ? 1 : 0,
    tagFeatures: getLadderTagFeatures(level),
  };
}

function timeModelVector(features) {
  return [
    1,
    features.points,
    features.rank,
    features.victorCount,
    features.avgVictorTime || 0,
    features.avgVictorAttempts || 0,
    features.hasWrTime,
    features.hasWrAttempts,
    ...features.tagFeatures,
  ];
}

function buildAttemptModelFeatures(level) {
  const points = Number(level.points);
  const rank = Number(level.modelRank || level.rank);
  const precision = Number(level.precision);
  const iaPerSecond = Number(level.iaPerSecond);
  const length = Number(level.length);
  const tps = Number(level.tps);
  const tier = String(level.tier || level.tierName || "").trim().toLowerCase();
  const victorCount = Array.isArray(level.victors) ? level.victors.length : 0;

  return [
    1,
    Number.isFinite(points) && points > 0 ? Math.log1p(points) : 0,
    Number.isFinite(rank) && rank > 0 ? Math.log1p(rank) : 0,
    CALIBRATION_TIER_SCORES[tier] ?? 0,
    Number.isFinite(precision) && precision > 0 ? Math.log1p(precision) : 0,
    Number.isFinite(precision) && precision > 0 ? 1 : 0,
    Number.isFinite(iaPerSecond) && iaPerSecond > 0 ? Math.log1p(iaPerSecond) : 0,
    Number.isFinite(iaPerSecond) && iaPerSecond > 0 ? 1 : 0,
    Number.isFinite(tps) && tps > 0 ? Math.log1p(tps) : 0,
    Number.isFinite(tps) && tps > 0 ? 1 : 0,
    Number.isFinite(length) && length > 0 ? Math.log1p(length) : 0,
    Number.isFinite(length) && length > 0 ? 1 : 0,
    level.is2Player === true ? 1 : 0,
    Math.log1p(Math.max(0, victorCount)),
    ...getLadderTagFeatures(level),
  ];
}

function buildFeatureScaler(rows) {
  if (!rows.length) return null;
  const p = rows[0].x.length;
  const means = Array(p).fill(0);
  const stds = Array(p).fill(0);
  const totalWeight = rows.reduce((sum, row) => sum + (Number.isFinite(row.weight) ? Math.max(row.weight, 0) : 1), 0);

  for (let i = 1; i < p; i++) {
    means[i] = rows.reduce((sum, row) => {
      const weight = Number.isFinite(row.weight) ? Math.max(row.weight, 0) : 1;
      return sum + weight * row.x[i];
    }, 0) / Math.max(totalWeight, 1e-6);
  }

  for (let i = 1; i < p; i++) {
    const variance = rows.reduce((sum, row) => {
      const diff = row.x[i] - means[i];
      const weight = Number.isFinite(row.weight) ? Math.max(row.weight, 0) : 1;
      return sum + weight * diff * diff;
    }, 0) / Math.max(totalWeight, 1e-6);
    const standardDeviation = Math.sqrt(variance);
    stds[i] = standardDeviation > 1e-9 ? standardDeviation : 1;
  }

  return { means, stds };
}

function standardizeFeatureVector(x, scaler) {
  if (!scaler) return x.slice();
  return x.map((value, index) => {
    if (index === 0) return 1;
    const std = scaler.stds[index];
    return std > 1e-9 ? (value - scaler.means[index]) / std : 0;
  });
}

function solveLinearSystem(a, b) {
  const n = a.length;
  const A = a.map(row => row.slice());
  const x = b.slice();

  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(A[j][i]) > Math.abs(A[pivot][i])) pivot = j;
    }
    if (Math.abs(A[pivot][i]) < 1e-12) return null;
    [A[i], A[pivot]] = [A[pivot], A[i]];
    [x[i], x[pivot]] = [x[pivot], x[i]];

    const inv = 1 / A[i][i];
    A[i][i] = 1;
    for (let j = i + 1; j < n; j++) A[i][j] *= inv;
    x[i] *= inv;

    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const factor = A[j][i];
      A[j][i] = 0;
      for (let k = i + 1; k < n; k++) A[j][k] -= factor * A[i][k];
      x[j] -= factor * x[i];
    }
  }

  return x;
}

function trainLinearRegression(rows, ridge = 0.01, fixedScaler = null) {
  if (!rows.length) return null;
  const p = rows[0].x.length;
  const scaler = fixedScaler || buildFeatureScaler(rows);
  const standardizedRows = rows.map(({ x, y, weight }) => ({
    x: standardizeFeatureVector(x, scaler),
    y,
    weight: Number.isFinite(weight) ? Math.max(weight, 0) : 1,
  }));
  const xtx = Array.from({ length: p }, () => Array(p).fill(0));
  const xty = Array(p).fill(0);

  standardizedRows.forEach(({ x, y, weight }) => {
    const target = Math.log(Math.max(y, 1e-6));
    for (let i = 0; i < p; i++) {
      xty[i] += weight * x[i] * target;
      for (let j = 0; j < p; j++) {
        xtx[i][j] += weight * x[i] * x[j];
      }
    }
  });

  for (let i = 0; i < p; i++) {
    xtx[i][i] += ridge * (i === 0 ? 0 : 1);
  }

  const weights = solveLinearSystem(xtx, xty);
  return weights ? { weights, featureCount: p, scaler } : null;
}

const globalTimeModelCache = new WeakMap();
const globalAttemptsModelCache = new WeakMap();

function getCachedGlobalTimeModel(levels) {
  if (globalTimeModelCache.has(levels)) return globalTimeModelCache.get(levels);
  const model = buildGlobalTimeModel(levels);
  globalTimeModelCache.set(levels, model);
  return model;
}

function buildGlobalTimeModel(levels) {
  const rows = [];

  levels.forEach(lvl => {
    const features = buildTimeModelFeatures(lvl);
    if (!features.avgVictorTime) return;
    const validVictors = lvl.victors.filter(v => v.seconds !== null && v.seconds > 0);
    const victorWeight = validVictors.length ? 1 / validVictors.length : 1;

    validVictors.forEach(v => {
      const sec = v.seconds;
      rows.push({ x: timeModelVector(features), y: sec, weight: victorWeight });
    });
  });

  if (!rows.length) return null;

  const model = trainLinearRegression(rows, 0.001);
  if (model) return { weights: model.weights, featureCount: model.featureCount, scaler: model.scaler };

  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  const meanTime = rows.reduce((sum, row) => sum + row.weight * Math.log(Math.max(row.y, 1e-6)), 0)
    / Math.max(totalWeight, 1e-6);
  const featureCount = timeModelVector(buildTimeModelFeatures(levels[0] || {})).length;
  return {
    weights: [Math.exp(meanTime), ...Array(featureCount - 1).fill(0)],
    featureCount,
    scaler: null,
  };
}

function getCachedGlobalAttemptsModel(levels) {
  if (globalAttemptsModelCache.has(levels)) return globalAttemptsModelCache.get(levels);
  const model = buildGlobalAttemptsModel(levels);
  globalAttemptsModelCache.set(levels, model);
  return model;
}

function buildGlobalAttemptsModel(levels) {
  const rows = [];

  levels.forEach(level => {
    const features = buildAttemptModelFeatures(level);
    const attemptStats = getRobustAttemptStats(level.victors.map(v => v.attempts));
    if (!attemptStats) return;
    rows.push({
      x: features,
      y: attemptStats.median,
      weight: 1,
    });
  });

  if (!rows.length) return null;

  const model = trainLinearRegression(rows, 0.1);
  if (model) return { weights: model.weights, featureCount: model.featureCount, scaler: model.scaler };

  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  const meanAttempts = rows.reduce((sum, row) => sum + row.weight * Math.log(Math.max(row.y, 1e-6)), 0)
    / Math.max(totalWeight, 1e-6);
  const featureCount = buildAttemptModelFeatures(levels[0] || {}).length;
  return {
    weights: [meanAttempts, ...Array(featureCount - 1).fill(0)],
    featureCount,
    scaler: null,
  };
}

function blendRegressionModels(priorModel, localModel, weight) {
  if (!priorModel && !localModel) return null;
  if (!priorModel) return localModel;
  if (!localModel) return priorModel;

  const effectiveWeight = clamp(weight, 0.05, 0.5);
  const priorWeight = 1 - effectiveWeight;
  const weights = priorModel.weights.map((value, index) => value * priorWeight + (localModel.weights[index] || 0) * effectiveWeight);

  return {
    weights,
    featureCount: priorModel.featureCount || localModel.featureCount,
    scaler: priorModel.scaler || localModel.scaler,
  };
}

function trainPlayerTimeModel(levels, playerName) {
  const playerRows = [];
  const ratios = [];
  const globalModel = getCachedGlobalTimeModel(levels);

  levels.forEach(lvl => {
    const parsedEntries = lvl.victors
      .map(v => ({
        name: v.name,
        sec: v.seconds,
        attempts: Number.isFinite(v.attempts) ? v.attempts : null,
      }))
      .filter(v => v.sec !== null && v.sec > 0);

    const playerEntry = parsedEntries.find(v => v.name === playerName);
    if (!playerEntry) return;

    const features = buildTimeModelFeatures(lvl);
    if (!features.avgVictorTime) return;

    playerRows.push({ x: timeModelVector(features), y: playerEntry.sec });

    if (playerEntry.sec > 0 && features.avgVictorTime > 0) {
      ratios.push(playerEntry.sec / features.avgVictorTime);
    }
  });

  const localModel = playerRows.length >= 15
    ? trainLinearRegression(playerRows, 0.1, globalModel?.scaler || null)
    : null;

  const localWeight = localModel
    ? clamp((playerRows.length - 14) / 10, 0.05, 0.5)
    : 0;

  const blendedModel = blendRegressionModels(
    globalModel,
    localModel ? { weights: localModel.weights, featureCount: localModel.featureCount, scaler: localModel.scaler } : null,
    localWeight,
  );

  const playerSkillRatio = ratios.length ? geometricMean(ratios) : null;
  const skillRatio = playerSkillRatio
    ? clamp(playerSkillRatio * (playerRows.length >= 15 ? localWeight : 0) + 1 * (1 - (playerRows.length >= 15 ? localWeight : 0)), 0.5, 2.0)
    : null;

  return {
    model: blendedModel,
    skillRatio,
    timeSampleCount: playerRows.length,
  };
}

function predictPlayerTime(level, model) {
  if (!model || !model.model || !model.model.weights) return null;
  const features = buildTimeModelFeatures(level);
  if (!features.avgVictorTime) return null;
  const x = timeModelVector(features);
  const standardizedX = model.model.scaler ? standardizeFeatureVector(x, model.model.scaler) : x;
  const logSeconds = model.model.weights.reduce((sum, w, i) => sum + w * standardizedX[i], 0);
  if (!Number.isFinite(logSeconds)) return null;
  return Math.exp(logSeconds);
}

function getCalibrationAttemptsBaseline(level, calibrationLevels) {
  if (!Array.isArray(calibrationLevels) || !calibrationLevels.length) return null;
  const neighbors = getNearestCalibrationNeighbors(level, calibrationLevels);
  const attempts = neighbors
    .map(neighbor => {
      const values = (neighbor.level.victors || [])
        .map(victor => Number(victor.attempts))
        .filter(value => Number.isFinite(value) && value > 0);
      return values.length
        ? { value: getRobustAttemptBaseline(values), weight: neighbor.weight }
        : null;
    })
    .filter(Boolean);
  return weightedMedian(attempts);
}

function predictPlayerAttempts(level, model, calibrationLevels = []) {
  if (!model || !model.weights) return null;
  const x = buildAttemptModelFeatures(level);
  const standardizedX = model.scaler ? standardizeFeatureVector(x, model.scaler) : x;
  const logAttempts = model.weights.reduce((sum, weight, index) => sum + weight * standardizedX[index], 0);
  if (!Number.isFinite(logAttempts)) return null;
  const modelPrediction = clamp(Math.exp(logAttempts), 1, 1000000);
  const localBaseline = getCalibrationAttemptsBaseline(level, calibrationLevels);
  if (localBaseline === null) return modelPrediction;
  return clamp(Math.exp(Math.log(modelPrediction) * 0.4 + Math.log(localBaseline) * 0.6), 1, 1000000);
}

const GAMEMODE_RATIO_NAMES = Object.freeze({
  C: "Cube",
  SH: "Ship",
  B: "Ball",
  U: "UFO",
  W: "Wave",
  R: "Robot",
  SP: "Spider",
  SW: "Swing",
});

const RATIO_SPEED_NAMES = Object.freeze(["0.5x", "1x", "2x", "3x", "4x"]);
const GAMEMODE_DIFFICULTY_ORDER = Object.freeze({
  SH: 8,
  U: 7,
  R: 6,
  SW: 5,
  C: 4,
  B: 3,
  SP: 2,
  W: 1,
});
const SPEED_DIFFICULTY_ORDER = Object.freeze({
  "4x": 5,
  "3x": 4,
  "2x": 3,
  "1x": 2,
  "0.5x": 1,
});
const GAMEMODE_FULL_NAME_ENTRIES = Object.entries(GAMEMODE_RATIO_NAMES)
  .map(([key, name]) => [key, name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")]);
const GAMEMODE_FULL_NAME_PATTERN = new RegExp(
  `\\b(${GAMEMODE_FULL_NAME_ENTRIES.map(([, name]) => name).join("|")})\\s+(\\d+(?:\\.\\d+)?)%`,
  "gi",
);
const GAMEMODE_KEY_BY_NAME = new Map(
  Object.entries(GAMEMODE_RATIO_NAMES).map(([key, name]) => [name.toLowerCase(), key])
);
const gamemodeRatioCache = new Map();
const ratioDetailsCache = new Map();

function parseGamemodeRatio(value) {
  const text = String(value || "");
  const cached = gamemodeRatioCache.get(text);
  if (cached !== undefined) return cached;
  const modes = new Map();
  const addMode = (key, percent) => {
    const parsedPercent = Number(percent);
    if (GAMEMODE_RATIO_NAMES[key] && Number.isFinite(parsedPercent) && parsedPercent > 0) {
      modes.set(key, (modes.get(key) || 0) + parsedPercent);
    }
  };

  for (const match of text.matchAll(GAMEMODE_FULL_NAME_PATTERN)) {
    const key = GAMEMODE_KEY_BY_NAME.get(match[1].toLowerCase());
    if (key) addMode(key, match[2]);
  }

  const shortPattern = /(?:^|\s)(SH|SP|SW|C|B|U|W|R)(\d+(?:\.\d+)?)\(\d+\)/g;
  for (const match of text.matchAll(shortPattern)) addMode(match[1], match[2]);

  const parsed = [...modes.entries()].map(([mode, percent]) => ({
    mode,
    name: GAMEMODE_RATIO_NAMES[mode],
    percent,
  }));
  gamemodeRatioCache.set(text, parsed);
  return parsed;
}

function parseRatioDetails(value) {
  const text = String(value || "");
  const cached = ratioDetailsCache.get(text);
  if (cached !== undefined) return cached;
  const speeds = new Map();
  const addSpeed = (speed, percent, changes) => {
    const parsedPercent = Number(percent);
    const parsedChanges = Number(changes);
    if (!RATIO_SPEED_NAMES.includes(speed) || !Number.isFinite(parsedPercent) || parsedPercent <= 0) return;
    speeds.set(speed, {
      percent: (speeds.get(speed)?.percent || 0) + parsedPercent,
      changes: (speeds.get(speed)?.changes || 0) + (Number.isFinite(parsedChanges) ? parsedChanges : 0),
    });
  };

  const fullPattern = /\b(0\.5x|1x|2x|3x|4x)\s+(\d+(?:\.\d+)?)%\s*\((\d+)\)/gi;
  for (const match of text.matchAll(fullPattern)) addSpeed(match[1].toLowerCase(), match[2], match[3]);

  const compactPattern = /(?:^|\s)(0\.5|1|2|3|4)X(\d+(?:\.\d+)?)\((\d+)\)/g;
  for (const match of text.matchAll(compactPattern)) addSpeed(`${match[1]}x`, match[2], match[3]);

  const mirrorHeader = text.match(/\bMirror\s*\((\d+)\)/i);
  const inverse = text.match(/\bInverse\s+(\d+(?:\.\d+)?)%\s*\((\d+)\)/i);
  const normal = text.match(/\bNormal\s+(\d+(?:\.\d+)?)%\s*\((\d+)\)/i);
  const compactInverse = text.match(/\bIM(\d+(?:\.\d+)?)\((\d+)\)/i);
  const compactNormal = text.match(/\bNM(\d+(?:\.\d+)?)\((\d+)\)/i);
  const fullMirrorSwitches = Number(inverse?.[2] || 0) + Number(normal?.[2] || 0);
  const compactMirrorSwitches = Number(compactInverse?.[2] || 0) + Number(compactNormal?.[2] || 0);
  const mirrorSwitches = mirrorHeader
    ? Number(mirrorHeader[1])
    : fullMirrorSwitches || compactMirrorSwitches;

  const details = {
    speeds: [...speeds.entries()].map(([speed, details]) => ({ speed, ...details })),
    mirrorSwitches: Number.isFinite(mirrorSwitches) ? mirrorSwitches : 0,
    inversePercent: Number(inverse?.[1] || compactInverse?.[1] || 0),
    normalPercent: Number(normal?.[1] || compactNormal?.[1] || 0),
    dualPercent: Number(text.match(/\bDual\s+(\d+(?:\.\d+)?)%/i)?.[1] || text.match(/\bD(\d+(?:\.\d+)?)/i)?.[1] || 0),
  };
  ratioDetailsCache.set(text, details);
  return details;
}

function getRatioDifficultyScore(value) {
  const details = parseRatioDetails(value);
  const modes = parseGamemodeRatio(value);
  if (!modes.length && !details.speeds.length && !details.mirrorSwitches
    && !details.dualPercent && !details.inversePercent) return null;

  const modeScore = modes.length
    ? modes.reduce((sum, mode) => sum + (GAMEMODE_DIFFICULTY_ORDER[mode.mode] || 0) * mode.percent, 0)
      / Math.max(modes.reduce((sum, mode) => sum + mode.percent, 0), 1) / 8
    : null;
  const speedScore = details.speeds.length
    ? details.speeds.reduce((sum, speed) => sum + (SPEED_DIFFICULTY_ORDER[speed.speed] || 0) * speed.percent, 0)
      / Math.max(details.speeds.reduce((sum, speed) => sum + speed.percent, 0), 1) / 5
    : null;
  const mirrorSwitchScore = details.mirrorSwitches > 0
    ? clamp(Math.log1p(details.mirrorSwitches) / Math.log1p(12), 0, 1)
    : null;
  const dualScore = details.dualPercent > 0 ? clamp(details.dualPercent / 100, 0, 1) : null;
  const inverseScore = details.inversePercent > 0 ? clamp(details.inversePercent / 100, 0, 1) : null;

  const weightedSignals = [
    [modeScore, 0.4],
    [speedScore, 0.25],
    [dualScore, 0.15],
    [inverseScore, 0.1],
    [mirrorSwitchScore, 0.1],
  ].filter(([score]) => score !== null);
  const totalWeight = weightedSignals.reduce((sum, [, weight]) => sum + weight, 0);
  if (!totalWeight) return null;

  return clamp(
    weightedSignals.reduce((sum, [score, weight]) => sum + score * weight, 0) / totalWeight,
    0,
    1,
  );
}

const playerAnalysisCache = new WeakMap();

function getPlayerAnalysisContext(levels) {
  let context = playerAnalysisCache.get(levels);
  if (context) return context;

  context = {
    componentsByPlayer: new Map(),
    skillsByPlayer: new Map(),
    leaderboardRankByPlayer: null,
    leaderboardSize: 0,
  };
  playerAnalysisCache.set(levels, context);
  return context;
}

function calculateSkillComponents(levels, playerName) {
  const context = getPlayerAnalysisContext(levels);
  const playerKey = String(playerName || "").trim().toLowerCase();
  if (!context.componentsByPlayer.has(playerKey)) {
    context.componentsByPlayer.set(
      playerKey,
      calculateSkillComponentsUncached(levels, playerName),
    );
  }
  return context.componentsByPlayer.get(playerKey);
}

function calculateSkillComponentsUncached(levels, playerName) {
  const speedRatios = [];
  const attemptRatios = [];
  const speedWeights = [];
  const attemptWeights = [];
  const specializedRatios = {
    precision: [],
    highTps: [],
    endurance: [],
    coordination: [],
  };
  const tagTimeRatios = Object.fromEntries(LADDER_TAG_KEYS.map(tag => [tag, []]));
  const tagAttemptRatios = Object.fromEntries(LADDER_TAG_KEYS.map(tag => [tag, []]));
  const gamemodeRatios = Object.fromEntries(
    Object.keys(GAMEMODE_RATIO_NAMES).map(mode => [mode, []])
  );
  const speedModeRatios = Object.fromEntries(
    RATIO_SPEED_NAMES.map(speed => [speed, []])
  );
  const ratioGamemodeRatios = [];
  const ratioSpeedRatios = [];
  const dualRatios = [];
  const inverseMirrorRatios = [];
  const mirrorRatios = [];
  const getCompletionTimestamp = (victor) => {
    if (typeof getVictorSortValue === "function") return getVictorSortValue(victor);
    const parsed = Date.parse(String(victor?.date || ""));
    return Number.isFinite(parsed) ? parsed : null;
  };
  const playerCompletionDates = levels.flatMap(level => level.victors || [])
    .filter(victor => victor.name === playerName)
    .map(getCompletionTimestamp)
    .filter(timestamp => timestamp !== null);
  const recencyRanks = new Map(
    [...new Set(playerCompletionDates)]
      .sort((a, b) => b - a)
      .map((timestamp, index) => [timestamp, index])
  );
  const getRecencyWeight = (timestamp) => {
    const recencyRank = recencyRanks.get(timestamp);
    return recencyRank === undefined ? 1 : 1 / Math.sqrt(recencyRank + 1);
  };

  const playerLevels = levels.filter(level =>
    (level.victors || []).some(victor => victor.name === playerName)
  );
  const playerPrecisionBaseline = median(playerLevels
    .map(level => Number(level.precision))
    .filter(value => Number.isFinite(value) && value > 0));
  const ratioExposure = {
    levels: 0,
    modes: {},
    speeds: {},
    dualPercent: 0,
    inversePercent: 0,
    mirrorSwitches: 0,
  };
  playerLevels.forEach(level => {
    if (!level.ratio) return;
    const modes = parseGamemodeRatio(level.ratio);
    const details = parseRatioDetails(level.ratio);
    if (!modes.length && !details.speeds.length) return;
    ratioExposure.levels++;
    modes.forEach(({ mode, name, percent }) => {
      if (!ratioExposure.modes[mode]) ratioExposure.modes[mode] = { name, percent: 0 };
      ratioExposure.modes[mode].percent += percent;
    });
    details.speeds.forEach(({ speed, percent }) => {
      ratioExposure.speeds[speed] = (ratioExposure.speeds[speed] || 0) + percent;
    });
    ratioExposure.dualPercent += details.dualPercent;
    ratioExposure.inversePercent += details.inversePercent;
    ratioExposure.mirrorSwitches += details.mirrorSwitches;
  });
  const playerTierCounts = new Map();
  playerLevels.forEach(level => {
    const tier = String(level.tier || "").trim().toLowerCase();
    if (tier) playerTierCounts.set(tier, (playerTierCounts.get(tier) || 0) + 1);
  });
  const playerPrimaryTier = [...playerTierCounts.entries()]
    .sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const playerTwoPlayerCount = playerLevels.filter(level => level.is2Player === true).length;
  const playerMostlyTwoPlayer = playerLevels.length > 0
    && playerTwoPlayerCount / playerLevels.length >= 0.5;

  const metricValues = (field) => levels
    .map(level => Number(level?.[field]))
    .filter(value => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  const upperQuartile = (values) => values.length
    ? values[Math.min(values.length - 1, Math.floor((values.length - 1) * 0.75))]
    : null;
  const precisionThreshold = upperQuartile(metricValues("precision"));
  const tpsThreshold = upperQuartile(metricValues("tps"));
  const lengthThreshold = upperQuartile(metricValues("length"));

  const addSpecializedRatio = (dimension, ratio, weight) => {
    if (Number.isFinite(ratio) && ratio > 0) specializedRatios[dimension].push({ ratio, weight });
  };

  levels.forEach(lvl => {
    const parsedEntries = lvl.victors
      .map(v => ({
        name: v.name,
        sec: v.seconds,
        attempts: Number.isFinite(v.attempts) ? v.attempts : null,
        date: getCompletionTimestamp(v),
      }))
      .filter(v => v.sec !== null && v.sec > 0);
    if (parsedEntries.length < 2) return;

    const playerEntry = parsedEntries.find(v => v.name === playerName);
    if (!playerEntry) return;

    const comparisonEntries = parsedEntries.filter(v => v.name !== playerName);
    if (!comparisonEntries.length) return;

    const timeBaseline = median(comparisonEntries.map(v => v.sec));
    const attemptsWithData = comparisonEntries.filter(v => v.attempts !== null && v.attempts > 0);
    const attemptBaseline = attemptsWithData.length
      ? median(attemptsWithData.map(v => v.attempts))
      : null;

    if (!timeBaseline || timeBaseline <= 0) return;

    const timeRatio = Math.log(playerEntry.sec / timeBaseline);
    const attemptRatio = attemptBaseline && attemptBaseline > 0 && playerEntry.attempts !== null && playerEntry.attempts > 0
      ? Math.log(playerEntry.attempts / attemptBaseline)
      : 0;

    const difficultyWeight = Number.isFinite(Number(lvl.points)) && Number(lvl.points) > 0
      ? clamp(Math.log1p(Number(lvl.points)) / Math.log1p(220), 0.35, 1.8)
      : 1;
    const sampleWeight = clamp(0.45 + parsedEntries.length * 0.18, 0.5, 2.5);
    const tierSimilarity = playerPrimaryTier
      && String(lvl.tier || "").trim().toLowerCase() === playerPrimaryTier
      ? 1.15
      : 1;
    const modeSimilarity = playerLevels.length > 0
      && Boolean(lvl.is2Player) === playerMostlyTwoPlayer
      ? 1.15
      : 1;
    const recencyWeight = getRecencyWeight(playerEntry.date);
    const precisionSignal = Number.isFinite(Number(lvl.precision)) && Number(lvl.precision) > 0
      && playerPrecisionBaseline
      ? clamp(1 + Math.min(0.25, Math.abs(Math.log(Number(lvl.precision) / playerPrecisionBaseline)) / 2), 1, 1.25)
      : 1;
    const stabilityWeight = comparisonEntries.length >= 3 ? 1.15 : comparisonEntries.length === 2 ? 1.05 : 1;
    const isTimeWr = String(lvl?.wrTime?.name || "").trim() === String(playerName || "").trim();
    const isAttemptWr = String(lvl?.wrAttempts?.name || "").trim() === String(playerName || "").trim();
    const recordCount = (isTimeWr ? 1 : 0) + (isAttemptWr ? 1 : 0);
    const recordBoost = 1 + 0.05 * Math.log1p(recordCount);
    const confidenceWeight = difficultyWeight * sampleWeight * tierSimilarity * modeSimilarity * precisionSignal * stabilityWeight * recordBoost * recencyWeight;
    const ratioDetails = parseRatioDetails(lvl.ratio);
    const speedLoad = ratioDetails.speeds.reduce(
      (sum, speed) => sum + (Number(speed.speed.replace("x", "")) || 1) * speed.percent / 100,
      0
    );
    const mirrorLoad = ratioDetails.mirrorSwitches > 0
      ? Math.min(1.5, Math.log1p(ratioDetails.mirrorSwitches) / 2)
      : 0;
    const ratioWeight = confidenceWeight * clamp(0.6 + speedLoad / 2 + mirrorLoad / 2, 0.6, 2.5);

    speedRatios.push(timeRatio);
    speedWeights.push(confidenceWeight);

    parseGamemodeRatio(lvl.ratio).forEach(({ mode, percent }) => {
      ratioGamemodeRatios.push({ ratio: timeRatio, weight: ratioWeight * percent / 100 });
      gamemodeRatios[mode].push({
        ratio: timeRatio,
        weight: confidenceWeight * Math.min(percent, 100) / 100,
      });
    });
    ratioDetails.speeds.forEach(({ speed, percent }) => {
      ratioSpeedRatios.push({ ratio: timeRatio, weight: ratioWeight * percent / 100 });
      speedModeRatios[speed].push({ ratio: timeRatio, weight: ratioWeight * percent / 100 });
    });
    if (ratioDetails.dualPercent > 0) {
      dualRatios.push({ ratio: timeRatio, weight: ratioWeight * ratioDetails.dualPercent / 100 });
    }
    if (ratioDetails.inversePercent > 0) {
      inverseMirrorRatios.push({ ratio: timeRatio, weight: ratioWeight * ratioDetails.inversePercent / 100 });
    }
    if (ratioDetails.mirrorSwitches > 0) {
      mirrorRatios.push({ ratio: timeRatio, weight: ratioWeight });
    }
    if (precisionThreshold !== null && Number(lvl.precision) >= precisionThreshold) {
      addSpecializedRatio("precision", timeRatio, confidenceWeight);
    }
    if (tpsThreshold !== null && Number(lvl.tps) >= tpsThreshold) {
      addSpecializedRatio("highTps", timeRatio, confidenceWeight);
    }
    if (lengthThreshold !== null && Number(lvl.length) >= lengthThreshold) {
      addSpecializedRatio("endurance", timeRatio, confidenceWeight);
    }
    if (lvl.is2Player === true) {
      addSpecializedRatio("coordination", timeRatio, confidenceWeight);
    }

    if (attemptBaseline && attemptBaseline > 0 && playerEntry.attempts !== null && playerEntry.attempts > 0) {
      const attemptRatioLog = Math.log(playerEntry.attempts / attemptBaseline);
      attemptRatios.push(attemptRatioLog);
      attemptWeights.push(confidenceWeight);
    }
    normalizeLadderTags(lvl.tags).forEach(tag => {
      tagTimeRatios[tag].push({ ratio: timeRatio, weight: confidenceWeight });
      if (attemptBaseline && attemptBaseline > 0 && playerEntry.attempts !== null && playerEntry.attempts > 0) {
        tagAttemptRatios[tag].push({ ratio: attemptRatio, weight: confidenceWeight });
      }
    });
  });

  const summarizeRatios = (items, minimum = 0.7, maximum = 1.5) => {
    if (!items.length) return 1;
    const weightedMeanLog = items.reduce((sum, item) => sum + item.ratio * item.weight, 0)
      / items.reduce((sum, item) => sum + item.weight, 0);
    const robustLogRatio = median(items.map(item => item.ratio)) ?? weightedMeanLog;
    const factor = Math.exp((weightedMeanLog * 0.6) + (robustLogRatio * 0.4));
    const confidence = Math.min(1, items.length / 4);
    return clamp(1 + (factor - 1) * confidence, minimum, maximum);
  };

  const combinedSpeed = speedRatios.length
    ? (() => {
      const weightedMeanLog = speedRatios.reduce((sum, ratio, index) => sum + ratio * speedWeights[index], 0)
        / speedWeights.reduce((sum, weight) => sum + weight, 0);
      const robustLogRatio = median(speedRatios) ?? weightedMeanLog;
      return Math.exp((weightedMeanLog * 0.6) + (robustLogRatio * 0.4));
    })()
    : 1;

  const combinedAttempts = attemptRatios.length
    ? (() => {
      const weightedMeanLog = attemptRatios.reduce((sum, ratio, index) => sum + ratio * attemptWeights[index], 0)
        / attemptWeights.reduce((sum, weight) => sum + weight, 0);
      const robustLogRatio = median(attemptRatios) ?? weightedMeanLog;
      return Math.exp((weightedMeanLog * 0.6) + (robustLogRatio * 0.4));
    })()
    : 1;

  const speedScore = clamp(1 + (combinedSpeed - 1) * Math.min(1, speedRatios.length / 3), 0.55, 1.5);
  const attemptsScore = clamp(1 + (combinedAttempts - 1) * Math.min(1, attemptRatios.length / 6), 0.7, 1.5);
  const precisionScore = summarizeRatios(specializedRatios.precision);
  const highTpsScore = summarizeRatios(specializedRatios.highTps);
  const enduranceScore = summarizeRatios(specializedRatios.endurance);
  const coordinationScore = summarizeRatios(specializedRatios.coordination);
  const tagTimeSkills = Object.fromEntries(LADDER_TAG_KEYS.map(tag => [
    tag,
    tagTimeRatios[tag].length ? summarizeRatios(tagTimeRatios[tag]) : null,
  ]));
  const tagAttemptSkills = Object.fromEntries(LADDER_TAG_KEYS.map(tag => [
    tag,
    tagAttemptRatios[tag].length ? summarizeRatios(tagAttemptRatios[tag]) : null,
  ]));
  const gamemodes = Object.fromEntries(
    Object.entries(gamemodeRatios).map(([mode, samples]) => [
      mode,
      samples.length ? clamp(1 / summarizeRatios(samples, 0.55, 1.8), 0.55, 1.8) : null,
    ])
  );
  const speedModes = Object.fromEntries(
    Object.entries(speedModeRatios).map(([speed, samples]) => [
      speed,
      samples.length ? clamp(1 / summarizeRatios(samples, 0.55, 1.8), 0.55, 1.8) : null,
    ])
  );
  const combineRatioFactors = factors => {
    const usable = factors.filter(([factor]) => Number.isFinite(factor) && factor > 0);
    if (!usable.length) return 1;
    const totalWeight = usable.reduce((sum, [, weight]) => sum + weight, 0);
    return Math.exp(usable.reduce((sum, [factor, weight]) => sum + Math.log(factor) * weight, 0) / totalWeight);
  };
  const ratioGamemodeSkill = ratioGamemodeRatios.length ? clamp(1 / summarizeRatios(ratioGamemodeRatios, 0.55, 1.8), 0.55, 1.8) : null;
  const ratioSpeedSkill = ratioSpeedRatios.length ? clamp(1 / summarizeRatios(ratioSpeedRatios, 0.55, 1.8), 0.55, 1.8) : null;
  const dualSkill = dualRatios.length ? clamp(1 / summarizeRatios(dualRatios, 0.55, 1.8), 0.55, 1.8) : null;
  const inverseMirrorSkill = inverseMirrorRatios.length ? clamp(1 / summarizeRatios(inverseMirrorRatios, 0.55, 1.8), 0.55, 1.8) : null;
  const mirrorSwitching = mirrorRatios.length ? clamp(1 / summarizeRatios(mirrorRatios, 0.55, 1.8), 0.55, 1.8) : null;
  const ratioScore = combineRatioFactors([
    [ratioGamemodeSkill && 1 / ratioGamemodeSkill, 0.35],
    [ratioSpeedSkill && 1 / ratioSpeedSkill, 0.25],
    [dualSkill && 1 / dualSkill, 0.15],
    [inverseMirrorSkill && 1 / inverseMirrorSkill, 0.1],
    [mirrorSwitching && 1 / mirrorSwitching, 0.15],
  ]);
  const model = trainPlayerTimeModel(levels, playerName);
  const attemptsModel = getCachedGlobalAttemptsModel(levels);

  return {
    speed: speedScore,
    attempts: attemptsScore,
    precision: precisionScore,
    highTps: highTpsScore,
    endurance: enduranceScore,
    coordination: coordinationScore,
    tagTimeSkills,
    tagAttemptSkills,
    consistency: attemptsScore,
    gamemodes,
    speedModes,
    ratioScore,
    ratioGamemodeSkill,
    ratioSpeedSkill,
    dualSkill,
    inverseMirrorSkill,
    mirrorSwitching,
    ratioExposure,
    model,
    attemptsModel,
    skillRatio: model ? model.skillRatio : null,
  };
}

const PLAYER_SKILL_FOCUS_THRESHOLD = Math.log(1.1);

function inferPlayerSkillFocus(components) {
  const timeFactor = Number(components?.speed);
  const attemptsFactor = Number(components?.attempts);
  if (!Number.isFinite(timeFactor) || timeFactor <= 0
    || !Number.isFinite(attemptsFactor) || attemptsFactor <= 0) {
    return "balanced";
  }

  const relativeDifference = Math.log(timeFactor / attemptsFactor);
  if (relativeDifference < -PLAYER_SKILL_FOCUS_THRESHOLD) return "time";
  if (relativeDifference > PLAYER_SKILL_FOCUS_THRESHOLD) return "attempts";
  return "balanced";
}

const PLAYER_SKILL_WEIGHTS = Object.freeze({
  balanced: Object.freeze({ time: 0.375, attempts: 0.375, ratio: 0.25 }),
  time: Object.freeze({ time: 0.75, attempts: 0, ratio: 0.25 }),
  attempts: Object.freeze({ time: 0, attempts: 0.75, ratio: 0.25 }),
});

function calculatePlayerSkill(levels, playerName, focus = "balanced") {
  const context = getPlayerAnalysisContext(levels);
  const playerKey = String(playerName || "").trim().toLowerCase();
  const skillFocus = Object.prototype.hasOwnProperty.call(PLAYER_SKILL_WEIGHTS, focus)
    ? focus
    : "balanced";
  const cacheKey = `${playerKey}:${skillFocus}`;
  if (context.skillsByPlayer.has(cacheKey)) {
    return context.skillsByPlayer.get(cacheKey);
  }
  if (!context.leaderboardRankByPlayer) {
    const leaderboard = typeof buildLeaderboard === "function" ? buildLeaderboard(levels) : [];
    context.leaderboardRankByPlayer = new Map(
      leaderboard.map((player, index) => [
        String(player.name || "").trim().toLowerCase(),
        index,
      ])
    );
    context.leaderboardSize = leaderboard.length;
  }

  const components = calculateSkillComponents(levels, playerName);
  const weights = PLAYER_SKILL_WEIGHTS[skillFocus];
  const speedFactor = Number.isFinite(components.speed) && components.speed > 0
    ? components.speed
    : 1;
  const attemptsFactor = Number.isFinite(components.attempts) && components.attempts > 0
    ? components.attempts
    : 1;
  const ratioFactor = Number.isFinite(components.ratioScore) && components.ratioScore > 0
    ? components.ratioScore
    : 1;
  const rawSkill = Math.exp(
    weights.time * Math.log(speedFactor)
    + weights.attempts * Math.log(attemptsFactor)
    + weights.ratio * Math.log(ratioFactor)
  );

  const recordCount = (Array.isArray(levels) ? levels : []).reduce((count, lvl) => {
    const timeWr = String(lvl?.wrTime?.name || "").trim() === String(playerName || "").trim();
    const attemptWr = String(lvl?.wrAttempts?.name || "").trim() === String(playerName || "").trim();
    return count + (timeWr ? 1 : 0) + (attemptWr ? 1 : 0);
  }, 0);
  const recordBonus = 1 + 0.05 * Math.log1p(recordCount);
  const playerIndex = context.leaderboardRankByPlayer.get(playerKey) ?? -1;
  const rankPercentile = playerIndex >= 0 && context.leaderboardSize > 1
    ? 1 - playerIndex / (context.leaderboardSize - 1)
    : 0.5;
  const rankPrior = 0.85 + 0.45 * clamp(rankPercentile, 0, 1);

  const displaySkill = (Number.isFinite(rawSkill) && rawSkill > 0 ? 1 / rawSkill : 1)
    * recordBonus
    * rankPrior;
  const skill = Number.isFinite(displaySkill) && displaySkill > 0 ? displaySkill : 1;
  context.skillsByPlayer.set(cacheKey, skill);
  return skill;
}

function calculateAvgTimePerPoint(levels) {
  const weightedRatios = [];
  levels.forEach(lvl => {
    const times = lvl.victors.map(v => v.seconds).filter(t => t !== null && t > 0);
    if (times.length > 0 && lvl.points > 0) {
      weightedRatios.push({ ratio: trimmedMean(times) / lvl.points, weight: lvl.points });
    }
  });
  if (!weightedRatios.length) return null;
  const totalWeight = weightedRatios.reduce((sum, item) => sum + item.weight, 0);
  return weightedRatios.reduce((sum, item) => sum + item.ratio * item.weight, 0) / totalWeight;
}

function calculateAvgAttemptsPerPoint(levels) {
  const weightedRatios = [];
  levels.forEach(lvl => {
    const attempts = lvl.victors
      .map(v => Number(v.attempts))
      .filter(a => Number.isFinite(a) && a > 0);
    if (attempts.length > 0 && lvl.points > 0) {
      const baseline = getRobustAttemptBaseline(attempts);
      if (baseline !== null) weightedRatios.push({ ratio: baseline / lvl.points, weight: lvl.points });
    }
  });
  if (!weightedRatios.length) return null;
  const totalWeight = weightedRatios.reduce((sum, item) => sum + item.weight, 0);
  return weightedRatios.reduce((sum, item) => sum + item.ratio * item.weight, 0) / totalWeight;
}

function getVerifiedPrecisionBaseline(level, calibrationLevels) {
  if (!level.isUnverified || !Array.isArray(calibrationLevels)) return 525.4;
  const neighbors = getNearestCalibrationNeighbors(level, calibrationLevels, "precision");
  return weightedMedian(neighbors.map(neighbor => ({
    value: neighbor.level.precision,
    weight: neighbor.weight,
  }))) ?? 525.4;
}

function getPrecisionDifficultyMultiplier(level, calibrationLevels = []) {
  const precision = Number(level?.precision);
  if (!level?.isUnverified || !Number.isFinite(precision) || precision <= 0) return 1;
  const baseline = getVerifiedPrecisionBaseline(level, calibrationLevels);
  return baseline > 0 ? clamp(precision / baseline, 0.7, 1.8) : 1;
}

function getVerifiedTpsBaseline(level, calibrationLevels) {
  if (!level.isUnverified || !Array.isArray(calibrationLevels)) return null;
  const neighbors = getNearestCalibrationNeighbors(level, calibrationLevels, "tps");
  const nearby = weightedMedian(neighbors.map(neighbor => ({
    value: neighbor.level.tps,
    weight: neighbor.weight,
  })));
  if (nearby !== null) return nearby;

  const allTps = calibrationLevels
    .map(candidate => candidate.tps)
    .filter(tps => Number.isFinite(tps) && tps > 0);
  return allTps.length ? trimmedMean(allTps, 0.2) : null;
}

function getTpsDifficultyMultiplier(level, calibrationLevels = []) {
  const tps = Number(level?.tps);
  if (!level?.isUnverified || !Number.isFinite(tps) || tps <= 0) return 1;
  const baseline = getVerifiedTpsBaseline(level, calibrationLevels);
  const calibratedMultiplier = baseline && baseline > 0 ? clamp(tps / baseline, 1, 1.8) : 1;
  const hardTimingMultiplier = tps > 240
    ? clamp(1 + (tps - 240) / 1200, 1, 1.5)
    : 1;
  return Math.max(calibratedMultiplier, hardTimingMultiplier);
}

function getUnverifiedRankDifficultyMultiplier(level, maxPoints, calibrationLevels = []) {
  if (!level?.isUnverified) return 1;
  const rank = Number(level.modelRank || level._difficultyRank || level.rank);
  const maxRank = Math.max(1, Number(level._estimatedRankMax) || Number(maxPoints));
  if (!Number.isFinite(rank) || rank <= 0 || maxRank <= 1) return 1;

  const rankPercentile = clamp((maxRank - rank) / (maxRank - 1), 0, 1);
  const rankMultiplier = 0.85 + 0.45 * Math.pow(rankPercentile, 0.85);
  const precisionMultiplier = getPrecisionDifficultyMultiplier(level, calibrationLevels);
  const iaPerSecondMultiplier = getIaPerSecondDifficultyMultiplier(level, calibrationLevels);
  return clamp(rankMultiplier * precisionMultiplier * iaPerSecondMultiplier, 0.7, 2.2);
}

function getUnverifiedUncertaintyMultiplier(level) {
  if (!level?.isUnverified) return 1;
  const confidence = level.sourceConfidence ?? getUnverifiedSourceConfidence(level);
  return clamp(1.12 - confidence * 0.12, 1, 1.12);
}

function getUnverifiedMetadataPointMultiplier(level, calibrationLevels = []) {
  if (!level?.isUnverified) return 1;

  const precisionMultiplier = getPrecisionDifficultyMultiplier(level, calibrationLevels);
  const iaPerSecondMultiplier = getIaPerSecondDifficultyMultiplier(level, calibrationLevels);
  const lengthMultiplier = getLengthDifficultyMultiplier(level, calibrationLevels);
  const tpsMultiplier = getTpsDifficultyMultiplier(level, calibrationLevels);
  const tierMultiplier = getTierDifficultyMultiplier(level);
  const elevatedSignals = [precisionMultiplier, iaPerSecondMultiplier, lengthMultiplier, tpsMultiplier]
    .filter(multiplier => multiplier >= 1.2).length;
  const extremeCombinationMultiplier = elevatedSignals >= 2 ? 1.05 : 1;
  const coordinationMultiplier = level.is2Player === true ? 1.08 : 1;
  const ratioDifficulty = getRatioDifficultyScore(level.ratio);
  const ratioMultiplier = ratioDifficulty === null
    ? 1
    : 0.9 + ratioDifficulty * 0.4;

  return clamp(
    Math.pow(precisionMultiplier, 0.35)
      * Math.pow(iaPerSecondMultiplier, 0.35)
      * Math.pow(lengthMultiplier, 0.35)
      * Math.pow(tierMultiplier, 0.2)
      * Math.pow(tpsMultiplier, 0.35)
      * extremeCombinationMultiplier
      * coordinationMultiplier
      * ratioMultiplier,
    0.85,
    1.65,
  );
}

function getUnverifiedCoordinationDifficultyMultiplier(level) {
  return level?.isUnverified && level.is2Player === true ? 1.12 : 1;
}

function getVerifiedTimeCalibration(level, calibrationLevels) {
  if (!level.isUnverified || !Array.isArray(calibrationLevels)) return 1;
  let timeProfile = calibrationTimeProfileCache.get(calibrationLevels);
  if (!timeProfile) {
    const ratiosByLevel = new Map();
    const allTimes = [];
    const points = [];
    calibrationLevels.forEach(candidate => {
      const times = candidate.victors.map(v => v.seconds).filter(seconds => seconds > 0);
      times.forEach(time => allTimes.push(time));
      if (candidate.points > 0) points.push(candidate.points);
      if (times.length && candidate.points > 0) {
        ratiosByLevel.set(candidate, trimmedMean(times) / candidate.points);
      }
    });
    const overallRatio = allTimes.length
      ? trimmedMean(allTimes) / Math.max(trimmedMean(points), 1)
      : null;
    timeProfile = { ratiosByLevel, overallRatio };
    calibrationTimeProfileCache.set(calibrationLevels, timeProfile);
  }

  const ratios = getNearestCalibrationNeighbors(level, calibrationLevels, null)
    .map(neighbor => {
      const value = timeProfile.ratiosByLevel.get(neighbor.level);
      return Number.isFinite(value) && value > 0
        ? { value, weight: neighbor.weight }
        : null;
    })
    .filter(ratio => ratio && Number.isFinite(ratio.value) && ratio.value > 0);
  if (!ratios.length) return 1;
  const nearbyRatio = weightedMedian(ratios);
  return timeProfile.overallRatio && nearbyRatio
    ? clamp(nearbyRatio / timeProfile.overallRatio, 0.7, 1.5)
    : 1;
}

function getUnverifiedMinimumSeconds(level, avgTimePerPoint) {
  if (!level?.isUnverified) return 0;
  const calibratedFloor = Number.isFinite(avgTimePerPoint) && avgTimePerPoint > 0 && level.points > 0
    ? level.points * avgTimePerPoint * 0.75
    : 0;
  return Math.max(8 * 60, calibratedFloor);
}

function blendPositiveEstimates(primary, fallback, primaryWeight = 0.7) {
  if (!Number.isFinite(primary) || primary <= 0) return fallback;
  if (!Number.isFinite(fallback) || fallback <= 0) return primary;
  const weight = clamp(primaryWeight, 0.1, 0.9);
  return Math.exp(weight * Math.log(primary) + (1 - weight) * Math.log(fallback));
}

function getObservedTimeSkillModifier(components) {
  const learnedRatio = Number(components?.skillRatio);
  const learnedSampleCount = Number(components?.model?.timeSampleCount);
  if (Number.isFinite(learnedRatio) && learnedRatio > 0 && learnedSampleCount >= 15) {
    return clamp(learnedRatio, 0.5, 2);
  }

  return 1;
}

function getLevelTagSkillMultiplier(level, components, skillKey) {
  const skills = normalizeLadderTags(level?.tags)
    .map(tag => Number(components?.[skillKey]?.[tag]))
    .filter(skill => Number.isFinite(skill) && skill > 0);
  return skills.length ? geometricMean(skills) : null;
}

function getLevelSkillModifiers(level, components) {
  const dimensionSkillValues = [];
  const skillFitValues = [];
  const addSkillFit = (skill, weight = 1) => {
    if (Number.isFinite(skill) && skill > 0 && Number.isFinite(weight) && weight > 0) {
      skillFitValues.push({ skill, weight });
    }
  };
  if (Number(level.precision) > 0 && components?.precision) dimensionSkillValues.push(components.precision);
  if (Number(level.tps) > 0 && components?.highTps) dimensionSkillValues.push(components.highTps);
  if (Number(level.length) > 0 && components?.endurance) dimensionSkillValues.push(components.endurance);
  if (level.is2Player === true && components?.coordination) dimensionSkillValues.push(components.coordination);
  const tagTimeSkill = getLevelTagSkillMultiplier(level, components, "tagTimeSkills");
  if (tagTimeSkill !== null) dimensionSkillValues.push(tagTimeSkill);
  dimensionSkillValues.forEach(skill => addSkillFit(1 / skill));
  const dimensionSkillModifier = dimensionSkillValues.length
    ? geometricMean(dimensionSkillValues)
    : 1;
  const gamemodeSkillValues = parseGamemodeRatio(level.ratio)
    .map(({ mode, percent }) => ({
      skill: Number(components?.gamemodes?.[mode]),
      weight: percent,
    }))
    .filter(({ skill }) => Number.isFinite(skill) && skill > 0);
  const gamemodeSkill = gamemodeSkillValues.length
    ? Math.exp(
      gamemodeSkillValues.reduce((sum, entry) => sum + Math.log(entry.skill) * entry.weight, 0)
        / gamemodeSkillValues.reduce((sum, entry) => sum + entry.weight, 0),
    )
    : 1;
  gamemodeSkillValues.forEach(({ skill, weight }) => addSkillFit(skill, weight / 100));
  const ratioDetails = parseRatioDetails(level.ratio);
  ratioDetails.speeds.forEach(({ speed, percent }) => {
    addSkillFit(Number(components?.speedModes?.[speed]), percent / 100);
  });
  if (ratioDetails.dualPercent > 0) {
    addSkillFit(Number(components?.dualSkill), ratioDetails.dualPercent / 100);
  }
  if (ratioDetails.inversePercent > 0) {
    addSkillFit(Number(components?.inverseMirrorSkill), ratioDetails.inversePercent / 100);
  }
  if (ratioDetails.mirrorSwitches > 0) {
    addSkillFit(Number(components?.mirrorSwitching), Math.min(3, Math.log1p(ratioDetails.mirrorSwitches)));
  }
  const gamemodeSkillModifier = clamp(1 / gamemodeSkill, 0.55, 1.8);
  const skillFitWeight = skillFitValues.reduce((sum, entry) => sum + entry.weight, 0);

  return {
    dimensionSkillModifier,
    gamemodeSkillModifier,
    skillFit: skillFitWeight
      ? Math.exp(
        skillFitValues.reduce((sum, entry) => sum + Math.log(entry.skill) * entry.weight, 0)
          / skillFitWeight,
      )
      : 1,
  };
}

function estimateLevelOutcome(level, components, avgTimePerPoint, avgAttemptsPerPoint, maxPoints, calibrationLevels = []) {
  const victorTimes = level.victors
    .map(v => v.seconds)
    .filter(t => t !== null && t > 0);
  const hasObservedTime = victorTimes.length > 0;

  const victorAttempts = level.victors
    .map(v => v.attempts)
    .filter(a => Number.isFinite(a) && a > 0);

  let baseTime;
  if (victorTimes.length > 0) {
    baseTime = trimmedMean(victorTimes);
  } else if (avgTimePerPoint !== null && level.points > 0) {
    baseTime = level.points * avgTimePerPoint;
  } else {
    baseTime = 7200;
  }

  if (!hasObservedTime) {
    baseTime *= getVerifiedTimeCalibration(level, calibrationLevels);
  }

  if (level.isUnverified && !hasObservedTime) {
    baseTime *= getUnverifiedRankDifficultyMultiplier(level, maxPoints, calibrationLevels);
    baseTime *= getTpsDifficultyMultiplier(level, calibrationLevels);
    baseTime *= getUnverifiedCoordinationDifficultyMultiplier(level);
  }

  let baseAttempts = null;
  if (victorAttempts.length > 0) {
    baseAttempts = getRobustAttemptBaseline(victorAttempts);
  } else if (avgAttemptsPerPoint !== null && level.points > 0) {
    baseAttempts = level.points * avgAttemptsPerPoint;
  }

  const modelPredictedAttempts = predictPlayerAttempts(
    level,
    components && components.attemptsModel ? components.attemptsModel : null,
    calibrationLevels,
  );
  if (modelPredictedAttempts !== null) baseAttempts = modelPredictedAttempts;

  function difficultyModifier(level, maxPoints) {
    const maxP = Math.max(1, maxPoints || 1);
    const norm = (level.points || 0) / maxP;
    const mod = 1 + (norm - 0.5) * 0.8;
    const attempts = level.victors
      .map(v => Number(v.attempts))
      .filter(a => Number.isFinite(a) && a > 0);
    const medianAttempts = getRobustAttemptBaseline(attempts);
    const attemptsFactor = medianAttempts === null ? 1 : clamp(1 + (medianAttempts / 50 - 1) * 0.25, 0.8, 2.0);
    const tierMultiplier = level.isUnverified ? getTierDifficultyMultiplier(level) : 1;
    return clamp(
      mod
      * attemptsFactor
      * tierMultiplier
      * getPrecisionDifficultyMultiplier(level, calibrationLevels)
      * getIaPerSecondDifficultyMultiplier(level, calibrationLevels)
      * getLengthDifficultyMultiplier(level, calibrationLevels),
      0.7,
      2.2,
    );
  }

  function familiarityModifier(level, playerName) {
    if (!playerName) return 1;
    const has = level.victors.some(v => v.name === playerName);
    if (has) return 0.85;
    return 1.0;
  }

  const famMod = familiarityModifier(level, components && components._playerName ? components._playerName : null);
  const { dimensionSkillModifier, gamemodeSkillModifier, skillFit } =
    getLevelSkillModifiers(level, components);

  const modelPredictedSeconds = predictPlayerTime(level, components && components.model ? components.model : null);
  const diffMod = hasObservedTime ? 1 : difficultyModifier(level, maxPoints);

  const learnedTimeModelIsUsable = hasObservedTime
    && Number(components?.model?.timeSampleCount) >= 15
    && Number.isFinite(Number(components?.skillRatio));
  const speedModifier = learnedTimeModelIsUsable
    ? 1
    : (components && components.speed ? components.speed : 1);
  const predictedMultiplier = speedModifier
    * dimensionSkillModifier
    * gamemodeSkillModifier
    * diffMod
    * famMod;
  const observedTimeSkillModifier = hasObservedTime
    ? getObservedTimeSkillModifier(components)
    : 1;
  const predicted = baseTime && baseTime > 0
    ? baseTime * predictedMultiplier * observedTimeSkillModifier
    : null;

  const modelSecondsCandidate = modelPredictedSeconds !== null
    ? hasObservedTime
      ? modelPredictedSeconds
      : modelPredictedSeconds
        * dimensionSkillModifier
        * (level.isUnverified ? getTierDifficultyMultiplier(level) : 1)
        * getPrecisionDifficultyMultiplier(level, calibrationLevels)
        * getIaPerSecondDifficultyMultiplier(level, calibrationLevels)
        * getLengthDifficultyMultiplier(level, calibrationLevels)
        * (level.isUnverified ? getTpsDifficultyMultiplier(level, calibrationLevels) : 1)
        * (level.isUnverified ? getUnverifiedCoordinationDifficultyMultiplier(level) : 1)
    : null;

  const wrTimeSeconds = level.wrTime ? parseTimeToSeconds(level.wrTime.time) : null;
  const minObserved = victorTimes.length ? Math.min(...victorTimes) : null;
  const bestObserved = wrTimeSeconds !== null ? wrTimeSeconds : minObserved;
  const LOWER_BOUND_FACTOR = 0.6;
  const lowerBound = bestObserved !== null ? bestObserved * LOWER_BOUND_FACTOR : null;

  const expectedSeconds = (() => {
    const blended = modelSecondsCandidate !== null && predicted !== null
      ? blendPositiveEstimates(modelSecondsCandidate, predicted, hasObservedTime ? 0.35 : 0.7)
      : (modelSecondsCandidate ?? predicted);
    if (blended === null || !Number.isFinite(blended)) return null;
    if (lowerBound !== null && blended < lowerBound) return lowerBound;
    return blended;
  })();

  const expectedAttempts = (() => {
    const tagAttemptSkill = getLevelTagSkillMultiplier(level, components, "tagAttemptSkills") ?? 1;
    const baselineAttempts = baseAttempts && baseAttempts > 0
      ? baseAttempts * (components && components.attempts ? components.attempts : 1) * tagAttemptSkill * famMod
      : null;
    const mergedModelAttempts = modelPredictedAttempts !== null && baselineAttempts !== null
      ? blendPositiveEstimates(modelPredictedAttempts, baselineAttempts, 0.7)
      : (modelPredictedAttempts ?? baselineAttempts);
    return mergedModelAttempts !== null && Number.isFinite(mergedModelAttempts)
      ? Math.max(mergedModelAttempts, 1)
      : null;
  })();

  return { expectedSeconds, expectedAttempts, skillFit };
}

function getTimeScore(playerSeconds, bestSeconds) {
  if (!Number.isFinite(playerSeconds)) return 0;
  if (!Number.isFinite(bestSeconds) || bestSeconds < 0) return 0;
  if (playerSeconds === 0) return bestSeconds >= 0 ? 1 : 0;
  if (bestSeconds <= 0) return 0;
  return Math.min(bestSeconds / playerSeconds, 1);
}

function projectedMultiplierFor(
  level,
  expectedSeconds,
  expectedAttempts,
  playerName,
) {
  const syntheticPlayer = {
    name: String(playerName || "projected-player").trim() || "projected-player",
    seconds: Number.isFinite(expectedSeconds) && expectedSeconds > 0 ? expectedSeconds : null,
    attempts: Number.isFinite(expectedAttempts) && expectedAttempts > 0 ? expectedAttempts : null,
    date: new Date().toISOString(),
  };

  const validEntries = (level.victors || [])
    .filter(isEligibleVictor)
    .map(victor => ({
      ...victor,
      name: String(victor.name || "").trim(),
      seconds: Number.isFinite(victor.seconds) ? victor.seconds : null,
      attempts: Number.isFinite(victor.attempts) && victor.attempts > 0 ? victor.attempts : null,
    }));
  const candidateName = syntheticPlayer.name.toLowerCase();
  const hasOtherVictor = validEntries.some(victor => victor.name.toLowerCase() !== candidateName);
  const completedPlayerNames = new Set(validEntries.map(victor => victor.name.toLowerCase()));
  const firstVictorBonus = !completedPlayerNames.has(candidateName)
    ? (typeof FIRST_VICTOR_BONUS !== "undefined" ? FIRST_VICTOR_BONUS : 0.1)
      * VariantUtils.getRepeatMultiplier(completedPlayerNames.size)
    : 0;

  const sortedValidEntries = sortVictorsByDate(validEntries);
  const players = [...sortedValidEntries, syntheticPlayer];
  const sortedPlayers = sortVictorsByDate(players);

  const timeRankings = sortedPlayers
    .filter(victor => Number.isFinite(victor.seconds))
    .sort((a, b) => {
      if (a.seconds !== b.seconds) return a.seconds - b.seconds;
      const aDate = getVictorSortValue(a);
      const bDate = getVictorSortValue(b);
      if (aDate == null && bDate == null) return 0;
      if (aDate == null) return 1;
      if (bDate == null) return -1;
      return aDate - bDate;
    });

  const attemptRankings = sortedPlayers
    .filter(victor => Number.isFinite(victor.attempts) && victor.attempts > 0)
    .sort((a, b) => a.attempts - b.attempts);

  const bestTimeSeconds = timeRankings.length ? Number(timeRankings[0].seconds) : null;
  const lowestAttempts = attemptRankings.length ? Number(attemptRankings[0].attempts) : null;
  const baseline = getScoringBaseline(level, validEntries);
  const performanceScores = [];
  if (baseline.timeSeconds !== null && Number.isFinite(expectedSeconds) && expectedSeconds > 0) {
    performanceScores.push({
      score: getTimeScore(expectedSeconds, baseline.timeSeconds),
      weight: typeof TIME_PERFORMANCE_WEIGHT !== "undefined" ? TIME_PERFORMANCE_WEIGHT : 0.7,
    });
  }
  if (baseline.attempts !== null && Number.isFinite(expectedAttempts) && expectedAttempts > 0) {
    performanceScores.push({
      score: getTimeScore(expectedAttempts, baseline.attempts),
      weight: typeof ATTEMPTS_PERFORMANCE_WEIGHT !== "undefined" ? ATTEMPTS_PERFORMANCE_WEIGHT : 0.3,
    });
  }
  if (level.isUnverified && performanceScores.length === 0) {
    return getTimelineMultiplier(level, syntheticPlayer.date);
  }

  const availableMetricWeight = performanceScores.reduce((total, item) => total + item.weight, 0);
  const performanceScore = availableMetricWeight
    ? performanceScores.reduce((total, item) => total + item.score * item.weight, 0) / availableMetricWeight
    : 0;
  const fastestCompletionBonus = typeof FASTEST_COMPLETION_BONUS !== "undefined" ? FASTEST_COMPLETION_BONUS : 0.2;
  const lowestAttemptsBonus = typeof LOWEST_ATTEMPTS_BONUS !== "undefined" ? LOWEST_ATTEMPTS_BONUS : 0.2;
  const timeRecordBonus = hasOtherVictor
    && Number.isFinite(expectedSeconds)
    && expectedSeconds > 0
    && Number.isFinite(bestTimeSeconds)
    && bestTimeSeconds > 0
    ? fastestCompletionBonus * Math.min(bestTimeSeconds / expectedSeconds, 1)
    : 0;
  const attemptsRecordBonus = hasOtherVictor
    && Number.isFinite(expectedAttempts)
    && expectedAttempts > 0
    && Number.isFinite(lowestAttempts)
    && lowestAttempts > 0
    ? lowestAttemptsBonus * Math.min(lowestAttempts / expectedAttempts, 1)
    : 0;

  const timelineMultiplier = getTimelineMultiplier(level, syntheticPlayer.date);
  return (performanceScore + timeRecordBonus + attemptsRecordBonus + firstVictorBonus)
    * timelineMultiplier;
}

function getSkillAdjustedWrPotential(playerSkill, wrHolderName, levels, rawPotential) {
  if (!rawPotential) return false;
  if (!wrHolderName) return true;
  const holderSkill = calculatePlayerSkill(levels, wrHolderName);
  if (!Number.isFinite(holderSkill) || holderSkill <= 0) return true;
  const skillGap = playerSkill / holderSkill;
  return skillGap >= 0.8;
}

function getCompletionAgeYears(date) {
  const timestamp = typeof getVictorSortValue === "function"
    ? getVictorSortValue({ date })
    : Date.parse(String(date || ""));
  if (!Number.isFinite(timestamp)) return 0;
  const ageYears = (Date.now() - timestamp) / (365.25 * 24 * 60 * 60 * 1000);
  return Number.isFinite(ageYears) && ageYears > 0 ? ageYears : 0;
}

function getRebeatGrowthFactor(ageYears) {
  return 1 - clamp(ageYears * 0.04, 0, 0.3);
}

function predictRebeatOutcome(outcome, completion, ageYears) {
  const ageProgress = clamp(ageYears / 5, 0, 1);
  const priorWeight = 0.65 - ageProgress * 0.35;
  const growthFactor = getRebeatGrowthFactor(ageYears);
  const personalizedSeconds = Number.isFinite(completion?.seconds)
    ? completion.seconds * growthFactor
    : null;
  const personalizedAttempts = Number.isFinite(completion?.attempts)
    ? completion.attempts * growthFactor
    : null;

  return {
    seconds: Number.isFinite(personalizedSeconds) && Number.isFinite(outcome.expectedSeconds)
      ? blendPositiveEstimates(personalizedSeconds, outcome.expectedSeconds, priorWeight)
      : outcome.expectedSeconds,
    attempts: Number.isFinite(personalizedAttempts) && Number.isFinite(outcome.expectedAttempts)
      ? blendPositiveEstimates(personalizedAttempts, outcome.expectedAttempts, priorWeight)
      : outcome.expectedAttempts,
  };
}

function buildRecommendations(levels, player, avgTimePerPoint, avgAttemptsPerPoint, maxPoints, allLevels = levels, calibrationLevels = [], allowRebeats = false) {
  if (!player) return [];
  const beaten = new Set(player.levels);
  const currentAwards = new Map();
  (Array.isArray(player.completionDetails) ? player.completionDetails : []).forEach((detail) => {
    const name = String(detail.name || "").trim().toLowerCase();
    const points = Number(detail.earnedPoints ?? detail.points);
    if (!name || !Number.isFinite(points)) return;
    const completion = {
      points,
      date: detail.date || "",
      seconds: Number(detail.seconds),
      attempts: Number(detail.attempts),
    };
    const existing = currentAwards.get(name);
    const timestamp = typeof getVictorSortValue === "function"
      ? getVictorSortValue(completion)
      : Date.parse(String(completion.date || ""));
    const existingTimestamp = existing
      ? (typeof getVictorSortValue === "function"
        ? getVictorSortValue(existing)
        : Date.parse(String(existing.date || "")))
      : null;
    const validTimestamp = Number.isFinite(timestamp);
    const existingValidTimestamp = Number.isFinite(existingTimestamp);
    if (!existing
      || (validTimestamp && !existingValidTimestamp)
      || (validTimestamp && existingValidTimestamp && timestamp >= existingTimestamp)
      || (!validTimestamp && !existingValidTimestamp)) {
      currentAwards.set(name, completion);
    }
  });
  const playerSkill = calculatePlayerSkill(levels, player.name);
  const variantContext = VariantUtils.createPlayerContext(player, allLevels);
  const variantProgress = variantContext.progress;
  const components = calculateSkillComponents(
    calibrationLevels.length ? calibrationLevels : levels,
    player.name,
  );

  components._playerName = player.name;

  const allOrderedLevels = [...allLevels].sort((a, b) => {
    const tierA = (a.tier || "unknown").toLowerCase();
    const tierB = (b.tier || "unknown").toLowerCase();
    if (tierA !== tierB) return tierA.localeCompare(tierB);
    return (b.points || 0) - (a.points || 0);
  });

  const recommendations = allOrderedLevels
    .filter(lvl => !beaten.has(lvl.name) || (allowRebeats && !player.isFullList))
    .map(lvl => {
      const basePoints = lvl.points || 0;
      if (basePoints <= 0) return null;

      const outcome = estimateLevelOutcome(lvl, components, avgTimePerPoint, avgAttemptsPerPoint, maxPoints, calibrationLevels);
      const isRebeat = beaten.has(lvl.name);
      const currentCompletion = isRebeat
        ? currentAwards.get(String(lvl.name || "").trim().toLowerCase())
        : null;
      if (isRebeat && !currentCompletion) return null;
      const completionAgeYears = isRebeat ? getCompletionAgeYears(currentCompletion?.date) : 0;
      const rebeatOutcome = isRebeat
        ? predictRebeatOutcome(outcome, currentCompletion, completionAgeYears)
        : null;
      const expectedSeconds = rebeatOutcome?.seconds ?? outcome.expectedSeconds;
      const expectedAttempts = rebeatOutcome?.attempts ?? outcome.expectedAttempts;
      if (expectedSeconds === null || expectedSeconds <= 0) {
        console.log("Rejected prediction:", {
          level: lvl.name,
          points: lvl.points,
          expectedSeconds,
          model: components.model,
        });
        return null;
      }

      if (isRebeat && (!Number.isFinite(currentCompletion.seconds)
        || !Number.isFinite(currentCompletion.attempts)
        || expectedSeconds >= currentCompletion.seconds
        || expectedAttempts === null
        || expectedAttempts >= currentCompletion.attempts)) {
        return null;
      }

      const expectedHours = expectedSeconds / 3600;
      const projectedMult = projectedMultiplierFor(
        lvl,
        expectedSeconds,
        expectedAttempts,
        player.name,
      );
      const currentPoints = isRebeat ? currentCompletion.points : 0;
      const repeatMultiplier = isRebeat
        ? VariantUtils.getNextRepeatMultiplier(player, lvl.name)
        : 1;
      const variantMultiplier = lvl.isVariant
        ? (isRebeat
          ? variantProgress.multiplierByVariantName.get(VariantUtils.normalizeName(lvl.name))
            ?? VariantUtils.getNextVariantMultiplier(player, lvl, allLevels, [], variantContext)
          : VariantUtils.getNextVariantMultiplier(player, lvl, allLevels, [], variantContext))
        : 1;
      const rawProjectedPoints = basePoints * projectedMult * repeatMultiplier;
      const projectedPoints = rawProjectedPoints * variantMultiplier;
      if (isRebeat && projectedPoints <= 1e-9) return null;
      const expectedValue = projectedPoints / expectedHours;
      const wrTimeSeconds = lvl.wrTime ? parseTimeToSeconds(lvl.wrTime.time) : null;
      const wrAttempts = lvl.wrAttempts ? Number(lvl.wrAttempts.attempts) : null;
      const levelAvgVictorTime = lvl.avgVictorTime ?? null;
      const levelAvgAttempts = lvl.avgVictorAttempts ?? null;
      const victorCount = lvl.victors.length;
      const confidence = victorCount > 0
        ? (victorCount / (victorCount + 3))
        : (lvl.isUnverified ? getUnverifiedSourceConfidence(lvl) * 0.5 : 0);
      const uncertainty = lvl.isUnverified
        ? clamp(0.35 - confidence * 0.2, 0.1, 0.35)
        : clamp(0.18 - confidence * 0.1, 0.05, 0.18);

      const alreadyOwnsTimeWr = String(lvl?.wrTime?.name || "").trim() === String(player.name || "").trim();
      const timeRawPotential = wrTimeSeconds !== null
        && expectedSeconds !== null
        && expectedSeconds < wrTimeSeconds;
      const timeWrPossible = alreadyOwnsTimeWr
        || getSkillAdjustedWrPotential(
          playerSkill,
          lvl?.wrTime?.name,
          levels,
          timeRawPotential,
        );
      const alreadyOwnsAttemptWr = String(lvl?.wrAttempts?.name || "").trim() === String(player.name || "").trim();
      const attemptsRawPotential = wrAttempts !== null
        && Number.isFinite(wrAttempts)
        && expectedAttempts !== null
        && expectedAttempts < wrAttempts;
      const attemptsWrPossible = alreadyOwnsAttemptWr
        || getSkillAdjustedWrPotential(
          playerSkill,
          lvl?.wrAttempts?.name,
          levels,
          attemptsRawPotential,
        );
      const hasWrTime = wrTimeSeconds !== null;
      const hasWrAttempts = wrAttempts !== null && Number.isFinite(wrAttempts);

      return {
        id: lvl.id || lvl.name,
        level: lvl.name,
        isRebeat,
        currentPoints,
        completionAgeYears,
        is2Player: lvl.is2Player === true,
        isUnverified: lvl.isUnverified === true,
        isPending: lvl.isUnverified === true && (
          String(lvl.verificationStatus || "").trim().toLowerCase() === "pending"
          ||
          String(lvl.tier || "").trim().toLowerCase() === "pending"
          || (Array.isArray(lvl.victors) && lvl.victors.length > 0)
        ),
        rank: lvl.isVariant ? null : (lvl.displayRank || lvl.rank || null),
        isVariant: lvl.isVariant === true,
        variantParentName: lvl.variantParentName || "",
        variantMultiplier,
        repeatMultiplier,
        estimatedMainListRank: lvl.isVariant ? null : getEstimatedMainListRank(lvl, calibrationLevels),
        estimatedMainListRankRange: lvl.tierEstimatedRankRange || null,
        basePoints,
        effectiveBasePoints: basePoints * variantMultiplier * repeatMultiplier,
        rawProjectedPoints,
        projectedMult,
        projectedPoints,
        skillFit: outcome.skillFit,
        expectedHours,
        expectedSeconds,
        expectedAttempts,
        expectedValue,
        pointUncertainty: uncertainty,
        timeUncertainty: uncertainty,
        projectedPointsLower: projectedPoints * (1 - uncertainty),
        projectedPointsUpper: projectedPoints * (1 + uncertainty),
        expectedHoursLower: expectedHours * (1 - uncertainty),
        expectedHoursUpper: expectedHours * (1 + uncertainty),
        victorCount: victorCount,
        timeWrPossible,
        attemptsWrPossible,
        hasWrTime,
        hasWrAttempts,
        wrConfidence: confidence,
      };
    })
    .filter(Boolean)
    .reduce((unique, rec) => {
      const key = String(rec.id).trim().toLowerCase();
      if (!key || unique.some(item => String(item.id).trim().toLowerCase() === key)) return unique;
      unique.push(rec);
      return unique;
    }, []);

  return recommendations.sort((a, b) => b.expectedValue - a.expectedValue);
}

function pruneDominatedRecommendations(recommendations) {
  if (!Array.isArray(recommendations) || recommendations.length <= 1) return recommendations;

  const bonusPotential = recommendation => ({
    timeWrPossible: recommendation.timeWrPossible === true,
    attemptsWrPossible: recommendation.attemptsWrPossible === true,
    wrConfidence: recommendation.wrConfidence || 0,
  });
  const noWorseBonusPotential = (dominator, candidate) => {
    const dominatorBonus = bonusPotential(dominator);
    const candidateBonus = bonusPotential(candidate);
    return dominatorBonus.timeWrPossible >= candidateBonus.timeWrPossible
      && dominatorBonus.attemptsWrPossible >= candidateBonus.attemptsWrPossible
      && dominatorBonus.wrConfidence >= candidateBonus.wrConfidence;
  };

  return recommendations.filter((candidate, candidateIndex) => {
    const candidatePoints = candidate.projectedPoints || 0;
    const candidateHours = candidate.expectedHours || 0;

    return !recommendations.some((other, otherIndex) => {
      if (candidateIndex === otherIndex) return false;

      const otherPoints = other.projectedPoints || 0;
      const otherHours = other.expectedHours || 0;
      const otherPointsLower = other.projectedPointsLower ?? otherPoints;
      const candidatePointsUpper = candidate.projectedPointsUpper ?? candidatePoints;
      const otherHoursUpper = other.expectedHoursUpper ?? otherHours;
      const candidateHoursLower = candidate.expectedHoursLower ?? candidateHours;
      const dominates = otherPointsLower >= candidatePointsUpper
        && otherHoursUpper <= candidateHoursLower
        && noWorseBonusPotential(other, candidate);
      const strictlyBetter = otherPoints > candidatePoints
        || otherHours < candidateHours
        || (other.timeWrPossible === true && candidate.timeWrPossible !== true)
        || (other.attemptsWrPossible === true && candidate.attemptsWrPossible !== true)
        || (other.wrConfidence || 0) > (candidate.wrConfidence || 0);

      return dominates && strictlyBetter;
    });
  });
}

function refineRouteLocalSearch(picks, items, targetPoints, maxIterations = 400) {
  if (!picks.length) return { picks, time: 0 };

  let currentPicks = [...picks];
  let currentIds = new Set(currentPicks.map(p => p.id));
  let currentPoints = currentPicks.reduce((s, p) => s + (p.projectedPoints || 0), 0);
  let currentTime = currentPicks.reduce((s, p) => s + (p.expectedHours || 0), 0);

  let improved = true;
  let iterations = 0;

  while (improved && iterations < maxIterations) {
    improved = false;
    iterations++;

    for (let i = 0; i < currentPicks.length; i++) {
      const outgoing = currentPicks[i];
      const pointsWithout = currentPoints - (outgoing.projectedPoints || 0);
      const timeWithout = currentTime - (outgoing.expectedHours || 0);

      if (pointsWithout >= targetPoints && timeWithout < currentTime - 1e-9) {
        currentPicks.splice(i, 1);
        currentIds.delete(outgoing.id);
        currentPoints = pointsWithout;
        currentTime = timeWithout;
        improved = true;
        break;
      }

      for (const candidate of items) {
        if (currentIds.has(candidate.id)) continue;
        const swappedPoints = pointsWithout + (candidate.projectedPoints || 0);
        const swappedTime = timeWithout + (candidate.expectedHours || 0);
        if (swappedPoints >= targetPoints && swappedTime < currentTime - 1e-9) {
          currentPicks[i] = candidate;
          currentIds.delete(outgoing.id);
          currentIds.add(candidate.id);
          currentPoints = swappedPoints;
          currentTime = swappedTime;
          improved = true;
          break;
        }
      }
      if (improved) break;
    }
  }

  return { picks: currentPicks, time: currentTime };
}

function buildFallbackRoute(items, targetPoints) {
  const sortedItems = [...items].sort((a, b) => {
    const aScore = (a.projectedPoints || 0) / Math.max(a.expectedHours || 1, 0.001);
    const bScore = (b.projectedPoints || 0) / Math.max(b.expectedHours || 1, 0.001);
    return bScore - aScore;
  });

  const picks = [];
  let totalTime = 0;
  let totalPoints = 0;

  for (const item of sortedItems) {
    picks.push(item);
    totalTime += item.expectedHours || 0;
    totalPoints += item.projectedPoints || 0;
    if (totalPoints + 1e-9 >= targetPoints) {
      return { time: totalTime, picks, fallback: false };
    }
  }

  return { time: totalTime, picks, fallback: true };
}

function optimizeParetoRoute(items, targetUnits, targetPoints, maxStates = 12000) {
  let states = [{ units: 0, time: 0, picks: [] }];

  for (const item of items) {
    const expanded = states.concat(states.map(state => ({
      units: state.units + item.units,
      time: state.time + item.expectedHours,
      picks: [...state.picks, item],
    })));

    expanded.sort((a, b) => a.units - b.units || a.time - b.time || a.picks.length - b.picks.length);
    const frontier = [];
    let bestTime = Infinity;
    for (const state of expanded) {
      if (state.time < bestTime - 1e-9) {
        frontier.push(state);
        bestTime = state.time;
      }
    }

    if (frontier.length > maxStates) {
      frontier.sort((a, b) => {
        const aDistance = Math.abs(a.units - targetUnits);
        const bDistance = Math.abs(b.units - targetUnits);
        return aDistance - bDistance || a.time - b.time;
      });
      frontier.length = maxStates;
    }
    states = frontier;
  }

  const validStates = states.filter(state => state.units >= targetUnits);
  const best = (validStates.length ? validStates : states)
    .sort((a, b) => a.time - b.time || Math.abs(a.units - targetUnits) - Math.abs(b.units - targetUnits))[0];
  if (!best || !best.picks.length) return null;

  const refined = refineRouteLocalSearch(best.picks, items, targetPoints);
  return { time: refined.time, picks: refined.picks, fallback: !validStates.length };
}

function getRoutePointValue(item) {
  return item?.isRebeat
    ? (item.projectedPoints || 0)
    : (item.effectiveBasePoints ?? item.basePoints ?? item.projectedPoints ?? 0);
}

function optimizeRoute(recommendations, targetPoints, granularity = 20) {
  if (!Array.isArray(recommendations) || !recommendations.length || targetPoints <= 0) {
    return { time: 0, picks: [], fallback: false };
  }

  const MAX_DP_UNITS = 60000;

  const effectiveGranularity = Number.isFinite(granularity) && granularity > 0
    ? granularity
    : 20;
  const adaptiveGranularity = Math.max(1, Math.min(100, Math.round(100 / Math.max(1, targetPoints))));
  let resolvedGranularity = Math.max(effectiveGranularity, adaptiveGranularity);

  const toUnits = item => Math.max(1, Math.round(getRoutePointValue(item) * resolvedGranularity));

  let items = pruneDominatedRecommendations(recommendations)
    .map(item => ({
      ...item,
      units: toUnits(item),
    }))
    .filter(item => item.units > 0)
    .sort((a, b) => {
      const aScore = (a.projectedPoints || 0) / Math.max(a.expectedHours || 1, 0.001);
      const bScore = (b.projectedPoints || 0) / Math.max(b.expectedHours || 1, 0.001);
      return bScore - aScore;
    });

  if (!items.length) {
    return { time: 0, picks: [], fallback: false };
  }

  let targetUnits = Math.max(1, Math.round(targetPoints * resolvedGranularity));
  let totalUnits = items.reduce((sum, item) => sum + item.units, 0);
  let largestItemUnits = Math.max(...items.map(item => item.units));
  let maxUnits = Math.min(totalUnits, targetUnits + largestItemUnits);

  if (maxUnits > MAX_DP_UNITS) {
    const paretoResult = optimizeParetoRoute(items, targetUnits, targetPoints);
    if (paretoResult) return paretoResult;

    const scale = MAX_DP_UNITS / maxUnits;
    resolvedGranularity = Math.max(1, Math.floor(resolvedGranularity * scale));
    items = items.map(item => ({
      ...item,
      units: toUnits(item),
    }));
    targetUnits = Math.max(1, Math.round(targetPoints * resolvedGranularity));
    totalUnits = items.reduce((sum, item) => sum + item.units, 0);
    largestItemUnits = Math.max(...items.map(item => item.units));
    maxUnits = Math.min(totalUnits, targetUnits + largestItemUnits);
  }

  const dpTime = new Float64Array(maxUnits + 1).fill(Infinity);
  const dpLevels = new Int32Array(maxUnits + 1).fill(Infinity);
  const dpParentUnits = new Int32Array(maxUnits + 1).fill(-1);
  const dpParentItem = new Int32Array(maxUnits + 1).fill(-1);
  dpTime[0] = 0;
  dpLevels[0] = 0;

  for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
    const item = items[itemIdx];
    for (let units = maxUnits; units >= 0; units--) {
      if (dpTime[units] === Infinity) continue;

      const nextUnits = units + item.units;
      if (nextUnits > maxUnits) continue;
      const nextTime = dpTime[units] + item.expectedHours;
      const nextLevels = dpLevels[units] + 1;

      if (nextTime < dpTime[nextUnits] - 1e-9
        || (Math.abs(nextTime - dpTime[nextUnits]) < 1e-9 && nextLevels < dpLevels[nextUnits])) {
        dpTime[nextUnits] = nextTime;
        dpLevels[nextUnits] = nextLevels;
        dpParentUnits[nextUnits] = units;
        dpParentItem[nextUnits] = itemIdx;
      }
    }
  }

  let bestUnits = 0;
  let bestTime = Infinity;
  let bestLevels = Infinity;

  for (let units = targetUnits; units <= maxUnits; units++) {
    if (dpTime[units] === Infinity) continue;

    const overshootUnits = units - targetUnits;
    const bestOvershootUnits = bestUnits - targetUnits;
    const isBetter = dpTime[units] < bestTime - 1e-9
      || (Math.abs(dpTime[units] - bestTime) < 1e-9 && (
        overshootUnits < bestOvershootUnits
        || (overshootUnits === bestOvershootUnits && dpLevels[units] < bestLevels)
      ));

    if (isBetter) {
      bestUnits = units;
      bestTime = dpTime[units];
      bestLevels = dpLevels[units];
    }
  }

  if (bestUnits === 0) {
    for (let units = maxUnits; units > 0; units--) {
      if (dpTime[units] < Infinity) {
        bestUnits = units;
        bestTime = dpTime[units];
        break;
      }
    }
  }

  if (bestUnits === 0 || dpTime[bestUnits] === Infinity) {
    return buildFallbackRoute(items, targetPoints);
  }

  const picks = [];
  let cursor = bestUnits;
  while (dpParentItem[cursor] !== -1) {
    picks.push(items[dpParentItem[cursor]]);
    cursor = dpParentUnits[cursor];
  }

  picks.reverse();

  const refined = refineRouteLocalSearch(picks, items, targetPoints);
  const totalProjectedPoints = refined.picks.reduce((sum, rec) => sum + (rec.projectedPoints || 0), 0);

  if (totalProjectedPoints + 1e-9 < targetPoints) {
    return buildFallbackRoute(items, targetPoints);
  }

  return {
    time: refined.time,
    picks: refined.picks,
    fallback: false,
  };
}

function reoptimizeRouteWithModifications(
  recommendations,
  targetPoints,
  currentPicks,
  lockedLevelIds = [],
  removedLevelIds = []
) {
  if (!Array.isArray(recommendations) || !recommendations.length || targetPoints <= 0) {
    return { time: 0, picks: [], fallback: false, message: "No recommendations available" };
  }

  const lockedSet = new Set(lockedLevelIds.map(id => String(id).trim().toLowerCase()));
  const removedSet = new Set(removedLevelIds.map(id => String(id).trim().toLowerCase()));
  const lockedPicks = [];
  const availableForReopt = [];

  recommendations.forEach(rec => {
    const recId = String(rec.id || rec.level).trim().toLowerCase();
    if (lockedSet.has(recId)) {
      lockedPicks.push(rec);
    } else if (!removedSet.has(recId)) {
      availableForReopt.push(rec);
    }
  });
  const lockedPoints = lockedPicks.reduce((sum, rec) => sum + getRoutePointValue(rec), 0);
  const lockedTime = lockedPicks.reduce((sum, rec) => sum + (rec.expectedHours || 0), 0);
  const remainingPointsNeeded = Math.max(0, targetPoints - lockedPoints);
  if (remainingPointsNeeded <= 0) {
    return {
      time: lockedTime,
      picks: lockedPicks,
      fallback: false,
      message: "Locked levels meet target",
    };
  }
  if (availableForReopt.length === 0) {
    return {
      time: lockedTime,
      picks: lockedPicks,
      fallback: true,
    };
  }
  const reoptResult = optimizeRoute(availableForReopt, remainingPointsNeeded);
  const combinedPicks = [...lockedPicks, ...reoptResult.picks];
  const combinedTime = lockedTime + reoptResult.time;

  return {
    time: combinedTime,
    picks: combinedPicks,
    fallback: reoptResult.fallback,
    lockedCount: lockedPicks.length,
    reoptCount: reoptResult.picks.length,
  };
}

function defaultTarget(leaderboard, currentName) {
  const idx = leaderboard.findIndex(p => p.name === currentName);
  if (idx <= 0) return leaderboard.find(p => p.name !== currentName) || null;
  return leaderboard[idx - 1];
}

const SURPASS_MARGIN = 0.01;

function targetRankSurpassPoints(leaderboard, targetPlayer) {
  if (!targetPlayer) return 0;
  return targetPlayer.points + SURPASS_MARGIN;
}

function projectLevelsAfterRoute(levels, picks) {
  if (!Array.isArray(levels) || !Array.isArray(picks) || !picks.length) return levels;

  const pickByLevel = new Map(
    picks.map(pick => [String(pick.id || pick.level).trim().toLowerCase(), pick])
  );
  const projectedPlayerName = "__projected-ladder-player__";

  return levels.map(level => {
    const levelKey = String(level.id || level.name).trim().toLowerCase();
    const pick = pickByLevel.get(levelKey);
    if (!pick) return level;

    const victors = Array.isArray(level.victors) ? [...level.victors] : [];
    victors.push({
      name: projectedPlayerName,
      date: "9999-12-31",
      seconds: Number.isFinite(pick.expectedSeconds) ? pick.expectedSeconds : null,
      attempts: Number.isFinite(pick.expectedAttempts) ? pick.expectedAttempts : null,
    });
    return { ...level, victors };
  });
}

function projectTargetPointsAfterRoute(levels, targetPlayer, picks) {
  if (!targetPlayer || !Array.isArray(levels) || !Array.isArray(picks) || !picks.length) {
    return (targetPlayer?.points || 0) + SURPASS_MARGIN;
  }

  const projectedLevels = projectLevelsAfterRoute(levels, picks);

  const projectedTarget = buildLeaderboard(projectedLevels)
    .find(player => player.name === targetPlayer.name);
  return (projectedTarget?.points ?? targetPlayer.points) + SURPASS_MARGIN;
}

function updateRecommendationsIncrementally(recommendations, selectedIds, removedIds) {
  if (!Array.isArray(recommendations)) return [];
  const excludedIds = new Set([...selectedIds, ...removedIds]);
  return recommendations.filter(recommendation => {
    const id = String(recommendation.id || recommendation.level).trim().toLowerCase();
    return id && !excludedIds.has(id);
  });
}

function hasValidIncrementalRoute(recommendations, targetPoints, routePoints) {
  if (routePoints + 1e-9 >= targetPoints) return true;
  return recommendations.some(recommendation => (recommendation.projectedPoints || 0) > 0);
}

const projectedRecommendationCache = new WeakMap();

function buildCachedProjectedRecommendations(
  levels,
  selected,
  currentPlayer,
  avgTimePerPoint,
  avgAttemptsPerPoint,
  maxPoints,
  calibrationLevels,
) {
  if (!Array.isArray(levels) || !Array.isArray(calibrationLevels)) return [];

  let byCalibration = projectedRecommendationCache.get(levels);
  if (!byCalibration) {
    byCalibration = new WeakMap();
    projectedRecommendationCache.set(levels, byCalibration);
  }
  let byRoute = byCalibration.get(calibrationLevels);
  if (!byRoute) {
    byRoute = new Map();
    byCalibration.set(calibrationLevels, byRoute);
  }

  const selectedIds = selected
    .map(pick => String(pick.id || pick.level).trim().toLowerCase())
    .sort();
  const playerLevels = Array.isArray(currentPlayer?.levels)
    ? currentPlayer.levels.map(level => String(level).trim().toLowerCase()).sort()
    : [];
  const key = JSON.stringify([
    currentPlayer?.name || "",
    playerLevels,
    selectedIds,
    avgTimePerPoint,
    avgAttemptsPerPoint,
    maxPoints,
  ]);
  if (byRoute.has(key)) return byRoute.get(key);

  const projectedLevels = projectLevelsAfterRoute(levels, selected);
  const projectedPlayer = {
    ...currentPlayer,
    levels: [...(currentPlayer.levels || []), ...selected.map(pick => pick.level)],
  };
  const recommendations = buildRecommendations(
    projectedLevels,
    projectedPlayer,
    avgTimePerPoint,
    avgAttemptsPerPoint,
    maxPoints,
    projectedLevels,
    calibrationLevels,
  );
  byRoute.set(key, recommendations);
  return recommendations;
}

function optimizeSequentialRoute(
  recommendations,
  levels,
  currentPlayer,
  targetPoints,
  avgTimePerPoint,
  avgAttemptsPerPoint,
  maxPoints,
  lockedLevelIds,
  removedLevelIds,
  calibrationLevels = [],
  packCatalog = []
) {
  const candidateIds = new Set(
    recommendations.map(rec => String(rec.id || rec.level).trim().toLowerCase())
  );
  const lockedSet = new Set(lockedLevelIds.map(id => String(id).trim().toLowerCase()));
  const removedSet = new Set(removedLevelIds.map(id => String(id).trim().toLowerCase()));
  const strategies = [
    (rec, packBonusPoints) => ((rec.baseProjectedPoints ?? rec.projectedPoints) + packBonusPoints) / Math.max(rec.expectedHours || 1, 0.001),
    (rec, packBonusPoints) => (rec.baseProjectedPoints ?? rec.projectedPoints) + packBonusPoints,
    rec => -(rec.expectedHours || 0),
  ];
  const routes = [];
  const packPointLevels = calibrationLevels.length ? calibrationLevels : levels;
  const variantContext = VariantUtils.createPlayerContext(currentPlayer, packPointLevels);

  strategies.forEach(score => {
    const selected = [];
    const selectedIds = new Set();
    let routePoints = 0;
    let routeTime = 0;
    let workingRecommendations = recommendations;
    let incrementalValid = true;

    const packBonusScorer = currentPlayer && packCatalog.length && typeof PackUtils !== "undefined"
      ? PackUtils.createRouteBonusScorer(currentPlayer, packCatalog, packPointLevels)
      : null;

    const getSelectedVariantNames = () => selected
      .filter(pick => pick.isVariant && !pick.isRebeat)
      .map(pick => pick.level);
    const getDynamicBasePoints = (pick) => {
      if (!pick.isVariant || pick.isRebeat) return Number(pick.projectedPoints) || 0;
      const multiplier = VariantUtils.getNextVariantMultiplier(
        currentPlayer,
        { name: pick.level },
        packPointLevels,
        getSelectedVariantNames(),
        variantContext,
      );
      return (Number(pick.rawProjectedPoints ?? pick.projectedPoints) || 0) * multiplier;
    };

    const select = (pick) => {
      const pickId = String(pick.id || pick.level).trim().toLowerCase();
      if (selectedIds.has(pickId)) return;
      const baseProjectedPoints = Number.isFinite(pick.baseProjectedPoints)
        ? pick.baseProjectedPoints
        : getDynamicBasePoints(pick);
      const hasKnownPackBonus = Number.isFinite(pick.packBonusPoints);
      const packBonusPoints = packBonusScorer?.addLevel(
        pick.level,
        hasKnownPackBonus ? pick.packBonusPoints : undefined,
      ) || 0;
      const scoredPick = {
        ...pick,
        baseProjectedPoints,
        packBonusPoints,
        projectedPoints: baseProjectedPoints + packBonusPoints,
      };
      scoredPick.expectedValue = scoredPick.projectedPoints / Math.max(scoredPick.expectedHours || 1, 0.001);
      selected.push(scoredPick);
      selectedIds.add(pickId);
      routePoints += scoredPick.projectedPoints;
      routeTime += scoredPick.expectedHours || 0;
    };

    recommendations
      .filter(rec => lockedSet.has(String(rec.id || rec.level).trim().toLowerCase()))
      .forEach(select);

    while (routePoints + 1e-9 < targetPoints) {
      let next = null;
      for (const recommendation of workingRecommendations) {
        const recommendationId = String(recommendation.id || recommendation.level).trim().toLowerCase();
        if (!candidateIds.has(recommendationId)
          || selectedIds.has(recommendationId)
          || removedSet.has(recommendationId)) continue;

        const baseProjectedPoints = getDynamicBasePoints(recommendation);
        const packBonusPoints = packBonusScorer?.getLevelAward(recommendation.level) || 0;
        const routeScore = score({ ...recommendation, baseProjectedPoints }, packBonusPoints);
        if (!next || routeScore > next.routeScore) {
          next = {
            recommendation,
            baseProjectedPoints,
            packBonusPoints,
            routeScore,
          };
        }
      }
      if (!next) break;

      select({
        ...next.recommendation,
        baseProjectedPoints: next.baseProjectedPoints,
        packBonusPoints: next.packBonusPoints,
      });
      if (incrementalValid) {
        workingRecommendations = updateRecommendationsIncrementally(
          workingRecommendations,
          selectedIds,
          removedSet,
        );
        incrementalValid = hasValidIncrementalRoute(workingRecommendations, targetPoints, routePoints);
      }

      if (!incrementalValid) {
        workingRecommendations = buildCachedProjectedRecommendations(
          levels,
          selected,
          currentPlayer,
          avgTimePerPoint,
          avgAttemptsPerPoint,
          maxPoints,
          calibrationLevels,
        ).filter(rec => candidateIds.has(String(rec.id || rec.level).trim().toLowerCase()));
        incrementalValid = true;
      }
    }

    routes.push({
      time: routeTime,
      picks: selected,
      fallback: routePoints + 1e-9 < targetPoints,
    });
  });

  return routes
    .filter(route => !route.fallback)
    .sort((a, b) => a.time - b.time)[0]
    || routes.sort((a, b) => b.picks.length - a.picks.length)[0]
    || { time: 0, picks: [], fallback: false };
}

function optimizeRouteWithProjectedTarget(
  recommendations,
  targetPlayer,
  levels,
  currentPoints,
  lockedLevelIds = [],
  removedLevelIds = [],
  currentPlayer = null,
  avgTimePerPoint = 0,
  avgAttemptsPerPoint = 0,
  maxPoints = 1,
  calibrationLevels = [],
  packCatalog = []
) {
  let targetPoints = (targetPlayer?.points || 0) + SURPASS_MARGIN;
  const pointsNeeded = Math.max(0, targetPoints - currentPoints);
  const result = currentPlayer
    ? optimizeSequentialRoute(
        recommendations,
        levels,
        currentPlayer,
        pointsNeeded,
        avgTimePerPoint,
        avgAttemptsPerPoint,
        maxPoints,
        lockedLevelIds,
        removedLevelIds,
        calibrationLevels,
        packCatalog
      )
    : lockedLevelIds.length > 0 || removedLevelIds.length > 0
      ? reoptimizeRouteWithModifications(recommendations, pointsNeeded, [], lockedLevelIds, removedLevelIds)
      : optimizeRoute(recommendations, pointsNeeded);

  return {
    ...result,
    targetPoints,
    pointsNeeded: Math.max(0, targetPoints - currentPoints),
  };
}