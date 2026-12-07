const DailyWeeklyChallenges = (() => {
  const CHALLENGE_START_DATE = "2026-12-02";
  const REWARDS = Object.freeze({
    daily: Object.freeze({ completion: 40, fastestTime: 80, lowestAttempts: 80 }),
    weekly: Object.freeze({ completion: 80, fastestTime: 200, lowestAttempts: 200 }),
  });
  const DAILY_MINIMUM_WEIGHT = 0.25;
  const DAILY_WEIGHT_RANK_RANGE = 512;
  const ACTIVE_ASSIGNMENTS_STORAGE_KEY = "pml_active_challenge_assignments";
  const FIXED_CHALLENGE_LEVELS = Object.freeze({
    "weekly:2026-11-30": "135264499",
    "weekly:2026-12-07": "92269608",
    "daily:2026-12-04": "127059047",
    "daily:2026-12-07": "131538234",
  });
  let memoryActiveAssignments = {};

  function getDateKey(value) {
    const match = String(value || "").trim().match(/^(\d{4}-\d{2}-\d{2})(?=$|T|\s)/);
    if (!match) return null;
    const date = new Date(`${match[1]}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1]
      ? match[1]
      : null;
  }

  function getVictorCompletion(value) {
    const match = String(value || "").trim().match(
      /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/i
    );
    if (!match) return null;

    const dateKey = getDateKey(match[1]);
    if (!dateKey) return null;
    if (match[2] === undefined) return { dateKey, timestamp: null };

    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    const seconds = Number(match[4] || 0);
    if (hours > 23 || minutes > 59 || seconds > 59) return null;

    const timeZone = match[6] || "Z";
    const timestamp = Date.parse(
      `${dateKey}T${match[2]}:${match[3]}${match[4] ? `:${match[4]}${match[5] || ""}` : ""}${timeZone}`
    );
    if (!Number.isFinite(timestamp)) return null;

    return {
      dateKey: new Date(timestamp).toISOString().slice(0, 10),
      timestamp,
    };
  }

  function shiftDate(dateKey, days) {
    const date = new Date(`${dateKey}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  function getWeekStartDate(dateKey) {
    const day = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
    return shiftDate(dateKey, -((day + 6) % 7));
  }

  function getPeriod(type, dateKey) {
    const startDate = type === "weekly" ? getWeekStartDate(dateKey) : dateKey;
    const endDate = shiftDate(startDate, type === "weekly" ? 7 : 1);
    return { startDate, endDate };
  }

  function getSortedLevels(levels) {
    return (Array.isArray(levels) ? levels : [])
      .map((level, index) => {
        const rank = Number(level.displayRank ?? level.rank);
        return {
          level,
          index,
          rank: Number.isFinite(rank) && rank > 0 ? rank : index + 1,
        };
      })
      .filter(({ level }) => String(level?.name || "").trim())
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map(({ level }) => level);
  }

  function hashSeed(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    }
    return hash >>> 0;
  }

  function getFixedChallengeLevel(levels, type, startDate) {
    const levelId = FIXED_CHALLENGE_LEVELS[`${type}:${startDate}`];
    if (!levelId) return null;
    return (Array.isArray(levels) ? levels : [])
      .find((level) => String(level?.id ?? "").trim() === levelId) || null;
  }

  function selectChallengeLevel(levels, type, startDate) {
    const fixedLevel = getFixedChallengeLevel(levels, type, startDate);
    if (fixedLevel) return fixedLevel;

    const sortedLevels = getSortedLevels(levels);
    if (!sortedLevels.length) return null;

    let candidates;
    if (type === "weekly") {
      candidates = sortedLevels.slice(0, Math.ceil(sortedLevels.length / 2));
    } else {
      candidates = sortedLevels;
    }

    let selectedLevel = null;
    let bestScore = Infinity;
    candidates.forEach((level) => {
      const rank = Number(level.displayRank ?? level.rank);
      const rankPosition = Number.isFinite(rank) && rank > 0
        ? Math.min(rank - 1, DAILY_WEIGHT_RANK_RANGE - 1) / (DAILY_WEIGHT_RANK_RANGE - 1)
        : 1;
      const weight = type === "daily"
        ? DAILY_MINIMUM_WEIGHT + (1 - DAILY_MINIMUM_WEIGHT) * rankPosition
        : 1;
      const levelId = String(level.id ?? "").trim();
      const levelKey = levelId
        ? `id:${levelId}`
        : `name:${String(level.name || "").trim().toLowerCase()}`;
      const randomValue = (hashSeed(`${type}:${startDate}:${levelKey}`) + 1) / 4294967297;
      const score = -Math.log(randomValue) / weight;
      if (score < bestScore) {
        selectedLevel = level;
        bestScore = score;
      }
    });
    return selectedLevel;
  }

  function createAssignment(type, startDate, level) {
    return {
      type,
      startDate,
      level: {
        id: level.id == null ? "" : String(level.id).trim(),
        name: String(level.name || "").trim(),
        rank: level.rank ?? null,
        displayRank: level.displayRank ?? null,
        points: level.points ?? 0,
        thumbnail: String(level.thumbnail || ""),
        showcaseVideoUrl: String(level.showcaseVideoUrl || ""),
        victors: (Array.isArray(level.victors) ? level.victors : []).map((victor) => ({
          name: String(victor?.name || ""),
          date: victor?.date ?? "",
          seconds: victor?.seconds ?? null,
          attempts: victor?.attempts ?? null,
          victorVideoUrl: String(victor?.victorVideoUrl || ""),
        })),
      },
    };
  }

  function getActiveAssignmentPeriods(today) {
    return ["daily", "weekly"].map((type) => ({
      type,
      startDate: getPeriod(type, today).startDate,
    }));
  }

  function loadActiveAssignments(today) {
    let storedAssignments = memoryActiveAssignments;
    let storageAvailable = true;
    try {
      const saved = window.localStorage.getItem(ACTIVE_ASSIGNMENTS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new TypeError("Saved challenge assignments must be an object.");
        }
        storedAssignments = { ...storedAssignments, ...parsed };
      }
    } catch (error) {
      storageAvailable = false;
      console.error("Could not load saved active challenge assignments.", error);
    }

    const activeAssignments = {};
    getActiveAssignmentPeriods(today).forEach(({ type, startDate }) => {
      const key = `${type}:${startDate}`;
      const assignment = storedAssignments[key];
      if (assignment?.type === type
        && assignment.startDate === startDate
        && typeof assignment.level?.name === "string"
        && assignment.level.name.trim()) {
        activeAssignments[key] = assignment;
      }
    });
    memoryActiveAssignments = activeAssignments;

    if (storageAvailable) {
      try {
        window.localStorage.setItem(ACTIVE_ASSIGNMENTS_STORAGE_KEY, JSON.stringify(activeAssignments));
      } catch (error) {
        console.error("Could not save active challenge assignments.", error);
      }
    }
    return activeAssignments;
  }

  function findAssignedLevel(levels, assignment) {
    const savedLevel = assignment.level;
    const savedId = String(savedLevel.id || "").trim();
    const currentLevels = Array.isArray(levels) ? levels : [];
    return (savedId
      ? currentLevels.find((level) => String(level?.id ?? "").trim() === savedId)
      : null)
      || currentLevels.find((level) => (
        String(level?.name || "").trim().toLowerCase() === savedLevel.name.trim().toLowerCase()
      ))
      || savedLevel;
  }

  function getChallengeLevel(levels, type, startDate, today = null) {
    const isCurrentPeriod = today && getPeriod(type, today).startDate === startDate;
    if (!isCurrentPeriod) return selectChallengeLevel(levels, type, startDate);

    const key = `${type}:${startDate}`;
    const assignments = loadActiveAssignments(today);
    const fixedLevel = getFixedChallengeLevel(levels, type, startDate);
    if (fixedLevel) {
      assignments[key] = createAssignment(type, startDate, fixedLevel);
      memoryActiveAssignments = assignments;
      try {
        window.localStorage.setItem(ACTIVE_ASSIGNMENTS_STORAGE_KEY, JSON.stringify(assignments));
      } catch (error) {
        console.error("Could not save the fixed challenge assignment.", error);
      }
      return fixedLevel;
    }

    const savedAssignment = assignments[key];
    if (savedAssignment) {
      const level = findAssignedLevel(levels, savedAssignment);
      assignments[key] = createAssignment(type, startDate, level);
      memoryActiveAssignments = assignments;
      try {
        window.localStorage.setItem(ACTIVE_ASSIGNMENTS_STORAGE_KEY, JSON.stringify(assignments));
      } catch (error) {
        console.error("Could not update the saved active challenge assignment.", error);
      }
      return level;
    }

    const level = selectChallengeLevel(levels, type, startDate);
    if (!level) return null;
    assignments[key] = createAssignment(type, startDate, level);
    memoryActiveAssignments = assignments;
    try {
      window.localStorage.setItem(ACTIVE_ASSIGNMENTS_STORAGE_KEY, JSON.stringify(assignments));
    } catch (error) {
      console.error("Could not save the active challenge assignment.", error);
    }
    return level;
  }

  function getCurrentChallenges(levels, now = new Date()) {
    const today = getDateKey(now.toISOString());
    if (!today) return [];
    return ["daily", "weekly"].map((type) => {
      const period = getPeriod(type, today);
      return {
        type,
        ...period,
        level: getChallengeLevel(levels, type, period.startDate, today),
        rewards: REWARDS[type],
      };
    });
  }

  function collectEvent(levels, type, startDate, today, now) {
    const period = getPeriod(type, startDate);
    const level = getChallengeLevel(levels, type, period.startDate, today);
    const players = new Map();
    if (!level) {
      return {
        type,
        ...period,
        level,
        participants: [],
        fastestTimeSeconds: null,
        fastestPlayers: [],
        lowestAttempts: null,
        lowestAttemptsPlayers: [],
      };
    }

    (Array.isArray(level.victors) ? level.victors : []).forEach((victor) => {
      if (!isEligibleVictor(victor)) return;
      const completion = getVictorCompletion(victor.date);
      const completionDate = completion?.dateKey;
      if (!completionDate
        || completionDate < CHALLENGE_START_DATE
        || completionDate > today
        || completionDate < period.startDate
        || completionDate >= period.endDate
        || (completion.timestamp !== null && completion.timestamp > now.getTime())) {
        return;
      }

      const playerKey = String(victor.name || "").trim().toLowerCase();
      let player = players.get(playerKey);
      if (!player) {
        player = {
          name: String(victor.name || "").trim(),
          bestTimeSeconds: null,
          bestAttempts: null,
        };
        players.set(playerKey, player);
      }

      const seconds = Number(victor.seconds);
      if (Number.isFinite(seconds) && seconds > 0
        && (player.bestTimeSeconds === null || seconds < player.bestTimeSeconds)) {
        player.bestTimeSeconds = seconds;
      }
      const attempts = Number(victor.attempts);
      if (Number.isFinite(attempts) && attempts > 0
        && (player.bestAttempts === null || attempts < player.bestAttempts)) {
        player.bestAttempts = attempts;
      }
    });

    const participants = [...players.values()];
    const recordedTimes = participants
      .map((player) => player.bestTimeSeconds)
      .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
    const recordedAttempts = participants
      .map((player) => player.bestAttempts)
      .filter((attempts) => Number.isFinite(attempts) && attempts > 0);
    const fastestTimeSeconds = recordedTimes.length ? Math.min(...recordedTimes) : null;
    const lowestAttempts = recordedAttempts.length ? Math.min(...recordedAttempts) : null;

    return {
      type,
      ...period,
      level,
      participants,
      fastestTimeSeconds,
      fastestPlayers: fastestTimeSeconds === null
        ? []
        : participants.filter((player) => player.bestTimeSeconds === fastestTimeSeconds).map((player) => player.name),
      lowestAttempts,
      lowestAttemptsPlayers: lowestAttempts === null
        ? []
        : participants.filter((player) => player.bestAttempts === lowestAttempts).map((player) => player.name),
    };
  }

  function getEventSummary(levels, type, startDate, now = new Date()) {
    const today = getDateKey(now.toISOString());
    return today
      ? collectEvent(levels, type, startDate, today, now)
      : collectEvent(levels, type, startDate, CHALLENGE_START_DATE, now);
  }

  function getPlayerBonusTotals(levels, now = new Date()) {
    const today = getDateKey(now.toISOString());
    if (!today || today < CHALLENGE_START_DATE) return new Map();

    const dailyPeriods = new Set();
    const weeklyPeriods = new Set();
    (Array.isArray(levels) ? levels : []).forEach((level) => {
      (Array.isArray(level.victors) ? level.victors : []).forEach((victor) => {
        if (!isEligibleVictor(victor)) return;
        const completion = getVictorCompletion(victor.date);
        const date = completion?.dateKey;
        if (!date
          || date < CHALLENGE_START_DATE
          || date > today
          || (completion.timestamp !== null && completion.timestamp > now.getTime())) return;
        dailyPeriods.add(date);
        weeklyPeriods.add(getWeekStartDate(date));
      });
    });

    const totals = new Map();
    function addBonus(playerName, type, category, points) {
      const key = playerName.toLowerCase();
      let player = totals.get(key);
      if (!player) {
        player = {
          name: playerName,
          daily: { completion: 0, fastestTime: 0, lowestAttempts: 0 },
          weekly: { completion: 0, fastestTime: 0, lowestAttempts: 0 },
          totalPoints: 0,
        };
        totals.set(key, player);
      }
      player[type][category] += points;
      player.totalPoints += points;
    }

    function applyPeriodBonuses(type, periodStarts) {
      periodStarts.forEach((startDate) => {
        const event = collectEvent(levels, type, startDate, today, now);
        const rewards = REWARDS[type];
        event.participants.forEach((player) => {
          addBonus(player.name, type, "completion", rewards.completion);
          if (event.fastestTimeSeconds !== null
            && player.bestTimeSeconds === event.fastestTimeSeconds) {
            addBonus(player.name, type, "fastestTime", rewards.fastestTime);
          }
          if (event.lowestAttempts !== null
            && player.bestAttempts === event.lowestAttempts) {
            addBonus(player.name, type, "lowestAttempts", rewards.lowestAttempts);
          }
        });
      });
    }

    applyPeriodBonuses("daily", dailyPeriods);
    applyPeriodBonuses("weekly", weeklyPeriods);
    return totals;
  }

  function getLevelVictorChallengeBonuses(levels, level, now = new Date()) {
    const breakdowns = new Map();
    const victors = Array.isArray(level?.victors) ? level.victors : [];
    victors.forEach((victor) => {
      breakdowns.set(victor, {
        daily: { completion: 0, fastestTime: 0, lowestAttempts: 0 },
        weekly: { completion: 0, fastestTime: 0, lowestAttempts: 0 },
        totalPoints: 0,
      });
    });

    const today = getDateKey(now.toISOString());
    if (!today || today < CHALLENGE_START_DATE || !level) return breakdowns;
    const getLevelKey = (candidate) => {
      const id = String(candidate?.id ?? "").trim();
      return id
        ? `id:${id}`
        : `name:${String(candidate?.name || "").trim().toLowerCase()}`;
    };
    const levelKey = getLevelKey(level);
    const periodStarts = { daily: new Set(), weekly: new Set() };

    victors.forEach((victor) => {
      if (!isEligibleVictor(victor)) return;
      const completion = getVictorCompletion(victor.date);
      const date = completion?.dateKey;
      if (!date
        || date < CHALLENGE_START_DATE
        || date > today
        || (completion.timestamp !== null && completion.timestamp > now.getTime())) return;
      periodStarts.daily.add(date);
      periodStarts.weekly.add(getWeekStartDate(date));
    });

    function addBonus(victor, type, category, points) {
      const breakdown = breakdowns.get(victor);
      if (!breakdown) return;
      breakdown[type][category] += points;
      breakdown.totalPoints += points;
    }

    ["daily", "weekly"].forEach((type) => {
      periodStarts[type].forEach((startDate) => {
        const challengeLevel = getChallengeLevel(levels, type, startDate, today);
        if (!challengeLevel || getLevelKey(challengeLevel) !== levelKey) return;
        const period = getPeriod(type, startDate);
        const recordsByPlayer = new Map();

        (Array.isArray(challengeLevel.victors) ? challengeLevel.victors : []).forEach((victor, index) => {
          if (!isEligibleVictor(victor)) return;
          const completion = getVictorCompletion(victor.date);
          const date = completion?.dateKey;
          if (!date
            || date < period.startDate
            || date >= period.endDate
            || date < CHALLENGE_START_DATE
            || date > today
            || (completion.timestamp !== null && completion.timestamp > now.getTime())) return;

          const playerKey = String(victor.name || "").trim().toLowerCase();
          if (!recordsByPlayer.has(playerKey)) recordsByPlayer.set(playerKey, []);
          recordsByPlayer.get(playerKey).push({
            victor,
            index,
            sortTime: completion.timestamp ?? Date.parse(`${date}T00:00:00Z`),
            seconds: Number(victor.seconds),
            attempts: Number(victor.attempts),
          });
        });

        const playerRecords = [...recordsByPlayer.values()].map((records) => {
          records.sort((a, b) => a.sortTime - b.sortTime || a.index - b.index);
          const times = records
            .map((record) => record.seconds)
            .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
          const attempts = records
            .map((record) => record.attempts)
            .filter((value) => Number.isFinite(value) && value > 0);
          return {
            records,
            bestTime: times.length ? Math.min(...times) : null,
            fewestAttempts: attempts.length ? Math.min(...attempts) : null,
          };
        });

        const fastestTime = playerRecords
          .map((player) => player.bestTime)
          .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
          .reduce((best, seconds) => best === null || seconds < best ? seconds : best, null);
        const fewestAttempts = playerRecords
          .map((player) => player.fewestAttempts)
          .filter((attempts) => Number.isFinite(attempts) && attempts > 0)
          .reduce((best, attempts) => best === null || attempts < best ? attempts : best, null);
        const rewards = REWARDS[type];

        playerRecords.forEach((player) => {
          const firstRecord = player.records[0];
          addBonus(firstRecord.victor, type, "completion", rewards.completion);

          if (fastestTime !== null && player.bestTime === fastestTime) {
            const winningRecord = player.records.find((record) => record.seconds === player.bestTime);
            addBonus(winningRecord.victor, type, "fastestTime", rewards.fastestTime);
          }
          if (fewestAttempts !== null && player.fewestAttempts === fewestAttempts) {
            const winningRecord = player.records.find((record) => record.attempts === player.fewestAttempts);
            addBonus(winningRecord.victor, type, "lowestAttempts", rewards.lowestAttempts);
          }
        });
      });
    });

    return breakdowns;
  }

  function getNextScoringRefreshAt(levels, now = new Date()) {
    const nowTimestamp = now.getTime();
    const today = getDateKey(now.toISOString());
    if (!today) return nowTimestamp;

    let nextRefreshAt = Date.parse(`${shiftDate(today, 1)}T00:00:00Z`);
    (Array.isArray(levels) ? levels : []).forEach((level) => {
      (Array.isArray(level.victors) ? level.victors : []).forEach((victor) => {
        if (!isEligibleVictor(victor)) return;
        const completion = getVictorCompletion(victor.date);
        if (completion?.timestamp > nowTimestamp && completion.timestamp < nextRefreshAt) {
          nextRefreshAt = completion.timestamp;
        }
      });
    });
    return nextRefreshAt;
  }

  return {
    getCurrentChallenges,
    getEventSummary,
    getPlayerBonusTotals,
    getLevelVictorChallengeBonuses,
    getNextScoringRefreshAt,
    getChallengeStartDate: () => CHALLENGE_START_DATE,
  };
})();
