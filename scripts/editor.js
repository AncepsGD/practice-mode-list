let dragSrcIndex = null;
let editingSource = "levels";
let editorHasLocalChanges = false;
let editorLastSavedSnapshot = null;
let editorConflictNoticeShown = false;
let editorBaselineData = null;
let editorEstimatedNames = [];
let editorEstimatedRankRange = null;
let editorEstimatedNamesPromise = null;

function updateEditorTierVisibility() {
  const table = document.getElementById("edit-level-table");
  if (table) {
    table.classList.toggle("verifications-only", editingSource === "verifications");
  }
  const tierFieldGroup = document.getElementById("tier-field-group");
  if (tierFieldGroup) {
    tierFieldGroup.style.display = editingSource === "verifications" ? "block" : "none";
  }
  const variantFieldGroup = document.getElementById("variant-of-field-group");
  if (variantFieldGroup) {
    variantFieldGroup.style.display = editingSource === "verifications" ? "none" : "block";
  }
}

function setEditingSource(source) {
  editingSource = source;
  updateEditorTierVisibility();
  syncEditorConflictState();
  if (source === "verifications") {
    loadVerificationsData().then(() => renderEditTable());
  }
  renderEditTable();
}

window.setEditingSource = setEditingSource;

function escapeEditorText(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function normalizeEditorItem(item, fallbackRank = null) {
  if (!item || typeof item !== "object") {
    return {
      rank: fallbackRank,
      name: "",
      creators: "",
      id: "",
      variantOf: "",
      length: "",
      tps: "",
      precision: "",
      iaPerSecond: "",
      ratio: "",
      tags: [],
      tagOverrides: {},
      showcaseVideo: "",
      image: "",
      packs: [],
      victors: [],
    };
  }

  const readString = (...values) => {
    for (const value of values) {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) return trimmed;
      }
    }
    return "";
  };

  const creators = readString(item.creators, item.creator, item.author);
  const id = readString(item.id, item.levelId);
  const name = readString(item.name, item.levelName);
  const variantOf = readString(item.variantOf);
  const showcaseVideo = readString(item.showcaseVideo, item.showcaseVideoUrl, item.video, item.showcase);
  const image = readString(item.image, item.thumbnail, item.thumb, item.levelImage);
  const legacyTwoPlayer = item.twoPlayer === true || item.twoPlayer === "2 Player" || item.twoPlayer === "2P" || item.twoPlayer === "true" || item.is2Player === true;
  const rank = Number.isFinite(Number(item.rank)) ? Number(item.rank) : fallbackRank;
  const rawTps = item.tps ?? item.TPS ?? item.tpsValue;
  const normalizedTps = rawTps === null || rawTps === undefined || (typeof rawTps === "string" && rawTps.trim() === "") || Number(rawTps) === 0 ? "" : String(Number(rawTps));
  const tps = Number.isFinite(Number(normalizedTps)) ? String(Number(normalizedTps)) : "";
  const rawLength = item.length ?? item.levelLength;
  const lengthValue = parseDurationToSeconds(rawLength) ?? Number(rawLength);
  const length = Number.isFinite(lengthValue) && lengthValue > 0 ? formatSecondsAsDuration(lengthValue) : "";
  const rawPrecision = item.precision ?? item.Precision;
  const normalizedPrecision = rawPrecision === null || rawPrecision === undefined || (typeof rawPrecision === "string" && rawPrecision.trim() === "") ? "" : String(Number(rawPrecision));
  const precisionValue = Number(normalizedPrecision);
  const precision = Number.isFinite(precisionValue) && precisionValue > 0 ? String(precisionValue) : "";
  const rawIaPerSecond = item.iaPerSecond ?? item.inputActivityPerSecond;
  const normalizedIaPerSecond = rawIaPerSecond === null || rawIaPerSecond === undefined
    || (typeof rawIaPerSecond === "string" && rawIaPerSecond.trim() === "")
    ? ""
    : String(Number(rawIaPerSecond));
  const iaPerSecondValue = Number(normalizedIaPerSecond);
  const iaPerSecond = Number.isFinite(iaPerSecondValue) && iaPerSecondValue > 0
    ? String(iaPerSecondValue)
    : "";
  const ratio = typeof item.ratio === "string" ? item.ratio.trim() : "";
  const tags = normalizeManualLevelTags([
    ...(Array.isArray(item.tags) ? item.tags : []),
    ...(legacyTwoPlayer ? ["2P"] : []),
  ]);
  const tagOverrides = normalizeLevelTagOverrides(item.tagOverrides);
  const victors = Array.isArray(item.victors) ? item.victors : [];
  const rawTier = readString(item.tier, item.tierName);
  const legacyPendingTier = rawTier.toLowerCase() === "pending";
  const tier = legacyPendingTier ? "" : rawTier;
  const rawRankRange = item.rankRange || item.estimatedRankRange;
  const rankRangeMin = Number(rawRankRange?.min ?? item.estimatedRankMin);
  const rankRangeMax = Number(rawRankRange?.max ?? item.estimatedRankMax);
  const rankRange = Number.isFinite(rankRangeMin) && Number.isFinite(rankRangeMax)
    && rankRangeMin > 0 && rankRangeMax > 0
    ? { min: Math.min(rankRangeMin, rankRangeMax), max: Math.max(rankRangeMin, rankRangeMax) }
    : null;

  return {
    rank,
    name,
    creators,
    id,
    variantOf,
    length,
    tps,
    precision,
    iaPerSecond,
    ratio,
    tags,
    tagOverrides,
    showcaseVideo,
    image,
    packs: Array.isArray(item.packs) ? item.packs : [],
    victors,
    tier,
    verificationStatus: item.verificationStatus || (legacyPendingTier || victors.length ? "Pending" : ""),
    rankRange,
  };
}

function getAutomaticTagLabelsFromForm(selectedTags = null) {
  const manualTags = normalizeManualLevelTags(selectedTags === null
    ? Array.from(
      document.querySelectorAll("#level-tags-options input[data-manual-tag]:checked"),
      (input) => input.dataset.manualTag,
    )
    : selectedTags);
  return new Set(getLevelTagDefinitions({
    length: document.getElementById("f-length").value,
    ratio: document.getElementById("f-ratio").value,
    tags: manualTags,
    is2Player: manualTags.includes("2P"),
  }).filter(({ type }) => type === "auto").map(({ label }) => label));
}

function updateTagOptionState(input) {
  const state = input.closest(".level-tag-option")?.querySelector(".level-tag-state");
  if (!state) return;

  const isAutomatic = input.dataset.autoTagMode === "auto";
  state.textContent = isAutomatic ? "Auto" : "Override";
  state.classList.toggle("level-tag-state-overridden", !isAutomatic);
}

function renderLevelTagOptions(selectedTags = [], tagOverrides = {}) {
  const container = document.getElementById("level-tags-options");
  if (!container) return;

  const selectedManualTags = new Set(normalizeManualLevelTags(selectedTags));
  const is2Player = selectedManualTags.has("2P");
  const calculatedTags = getAutomaticTagLabelsFromForm([...selectedManualTags]);
  const overrides = normalizeLevelTagOverrides(tagOverrides);
  const automaticOptions = AUTOMATIC_LEVEL_TAG_OPTIONS.map(({ key, label }) => {
    const automaticChecked = calculatedTags.has(label);
    const isDualSuppressed = is2Player && key === "dual";
    const hasOverride = !isDualSuppressed && Object.prototype.hasOwnProperty.call(overrides, key);
    const overrideMatchesAutomatic = hasOverride && overrides[key] === automaticChecked;
    const mode = !hasOverride || overrideMatchesAutomatic
      ? "auto"
      : overrides[key]
        ? "include"
        : "exclude";
    const checked = mode === "auto" ? automaticChecked : mode === "include";
    return `
      <label class="level-tag-option">
        <input type="checkbox" data-auto-tag-key="${escapeEditorText(key)}" data-auto-tag-mode="${mode}" aria-label="${escapeEditorText(label)}" ${isDualSuppressed ? "disabled" : ""} ${checked ? "checked" : ""} />
        <span>${escapeEditorText(label)}</span>
        <span class="level-tag-state${mode === "auto" ? "" : " level-tag-state-overridden"}" aria-hidden="true">${mode === "auto" ? "Auto" : "Override"}</span>
      </label>
    `;
  });
  const manualOptions = MANUAL_LEVEL_TAGS.map((tag) => {
    const displayLabel = tag === "2P" ? "2 Player" : tag;
    return `
      <label class="level-tag-option">
        <input type="checkbox" data-manual-tag="${escapeEditorText(tag)}" aria-label="${escapeEditorText(displayLabel)}" ${selectedManualTags.has(tag) ? "checked" : ""} />
        <span>${escapeEditorText(displayLabel)}</span>
      </label>
    `;
  });
  container.innerHTML = [...automaticOptions, ...manualOptions].join("");
}

function updateAutomaticTagCheckboxes() {
  const container = document.getElementById("level-tags-options");
  if (!container) return;

  const is2Player = normalizeManualLevelTags(Array.from(
    container.querySelectorAll("input[data-manual-tag]:checked"),
    (input) => input.dataset.manualTag,
  )).includes("2P");
  const calculatedTags = getAutomaticTagLabelsFromForm();
  container.querySelectorAll("input[data-auto-tag-key]").forEach((input) => {
    const option = AUTOMATIC_LEVEL_TAG_OPTIONS.find(({ key }) => key === input.dataset.autoTagKey);
    if (!option) return;

    const isDualSuppressed = is2Player && option.key === "dual";
    input.disabled = isDualSuppressed;
    if (isDualSuppressed) {
      input.checked = false;
      input.dataset.autoTagMode = "auto";
      updateTagOptionState(input);
      return;
    }

    const automaticChecked = calculatedTags.has(option.label);
    const mode = input.dataset.autoTagMode;
    if ((mode === "include" && !automaticChecked) || (mode === "exclude" && automaticChecked)) {
      input.checked = mode === "include";
    } else {
      input.checked = automaticChecked;
      input.dataset.autoTagMode = "auto";
    }
    updateTagOptionState(input);
  });
}

function readLevelTagSelectionsFromForm() {
  const tags = normalizeManualLevelTags(Array.from(
    document.querySelectorAll("#level-tags-options input[data-manual-tag]:checked"),
    (input) => input.dataset.manualTag,
  ));
  const tagOverrides = {};
  document.querySelectorAll("#level-tags-options input[data-auto-tag-key]").forEach((input) => {
    if (input.dataset.autoTagMode === "include") tagOverrides[input.dataset.autoTagKey] = true;
    if (input.dataset.autoTagMode === "exclude") tagOverrides[input.dataset.autoTagKey] = false;
  });
  return { tags, tagOverrides: normalizeLevelTagOverrides(tagOverrides) };
}

document.getElementById("f-length")?.addEventListener("input", updateAutomaticTagCheckboxes);
document.getElementById("f-ratio")?.addEventListener("input", updateAutomaticTagCheckboxes);
document.getElementById("level-tags-options")?.addEventListener("change", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  if (!input.dataset.autoTagKey) {
    if (input.dataset.manualTag === "2P") updateAutomaticTagCheckboxes();
    return;
  }

  const option = AUTOMATIC_LEVEL_TAG_OPTIONS.find(({ key }) => key === input.dataset.autoTagKey);
  if (!option) return;

  const automaticChecked = getAutomaticTagLabelsFromForm().has(option.label);
  input.dataset.autoTagMode = input.checked === automaticChecked
    ? "auto"
    : input.checked
      ? "include"
      : "exclude";
  updateTagOptionState(input);
});

function normalizeEditorLevelName(value) {
  return String(value ?? "").trim().toLowerCase();
}

function validateEditorRankRange(listSize) {
  const minInput = document.getElementById("f-rank-min");
  const maxInput = document.getElementById("f-rank-max");
  const minText = minInput.value.trim();
  const maxText = maxInput.value.trim();
  if (!minText && !maxText) return { range: null, valid: true };
  if (!minText || !maxText) {
    alert("Enter both the minimum and maximum rank, or leave both blank.");
    return { range: null, valid: false };
  }

  let min = Number(minText);
  let max = Number(maxText);
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    alert("Rank range values must be valid numbers.");
    return { range: null, valid: false };
  }
  if (min < 1 || max < 1) {
    alert("Rank range values cannot be below 1.");
    return { range: null, valid: false };
  }
  if (min > max) {
    alert("The minimum rank cannot be greater than the maximum rank.");
    return { range: null, valid: false };
  }

  if (Number.isFinite(listSize) && listSize > 0 && max > listSize) {
    alert(`The maximum rank exceeds the current list size (${listSize}) and will be clamped.`);
    max = listSize;
    maxInput.value = max;
  }
  if (Number.isFinite(listSize) && listSize > 0 && min > listSize) {
    alert(`The minimum rank exceeds the current list size (${listSize}).`);
    return { range: null, valid: false };
  }

  return { range: { min, max }, valid: true };
}

function renderRankEstimateBasis(level, hasSecretEstimate) {
  const container = document.getElementById("rank-estimate-basis");
  if (!container) return;
  const used = [];
  const missing = [];
  ["tps", "length", "precision", "iaPerSecond"].forEach(field => {
    const label = field === "tps"
      ? "TPS"
      : field === "iaPerSecond"
        ? "Input Activity"
        : field.charAt(0).toUpperCase() + field.slice(1);
    const value = field === "length" ? parseDurationToSeconds(level[field]) : Number(level[field]);
    if (Number.isFinite(value) && value > 0) used.push(label);
    else missing.push(label);
  });
  const ratioValue = String(level.ratio ?? document.getElementById("f-ratio")?.value ?? "").trim();
  if (ratioValue) used.push("Ratio");
  else missing.push("Ratio");
  if (level.tier) used.push("tier");
  else missing.push("tier");

  const victors = Array.isArray(level.victors) ? level.victors : [];
  const usableVictorEvidence = victors.some(victor => {
    const hasTime = typeof victor.time === "string" && victor.time.trim();
    const hasAttempts = Number(victor.attempts) > 0;
    return String(victor.name || "").trim() && (hasTime || hasAttempts);
  });
  if (usableVictorEvidence) used.push("victor names, times, and attempts");
  else missing.push("victor evidence");
  if (hasSecretEstimate) used.push("unverified rank estimate");

  container.textContent = `Estimated using ${used.join(", ") || "no matching inputs"}.`
    + (missing.length ? ` Missing: ${missing.join(", ")}.` : "");
  container.classList.add("visible");
}

function estimateRankFromLevel() {
  const level = {
    name: document.getElementById("f-name").value,
    tier: document.getElementById("f-tier").value,
    tps: document.getElementById("f-tps").value,
    length: document.getElementById("f-length").value,
    precision: document.getElementById("f-precision").value,
    iaPerSecond: document.getElementById("f-ia-per-second").value,
    ratio: document.getElementById("f-ratio").value,
    is2Player: readLevelTagSelectionsFromForm().tags.includes("2P"),
    isUnverified: editingSource === "verifications",
    victors: Array.from(document.querySelectorAll("#victors-list .victor-entry")).map(entry => ({
      name: entry.querySelector('[data-field="name"]').value,
      time: entry.querySelector('[data-field="time"]').value,
      attempts: entry.querySelector('[data-field="attempts"]').value,
    })),
  };
  const rangeValidation = validateEditorRankRange(Array.isArray(rawData) ? rawData.length : 0);
  if (!rangeValidation.valid) return;
  const enteredMin = rangeValidation.range?.min;
  const enteredMax = rangeValidation.range?.max;
  const hasEnteredRange = Boolean(rangeValidation.range);
  const matchesGeneratedRange = editorEstimatedRankRange
    && enteredMin === editorEstimatedRankRange.min
    && enteredMax === editorEstimatedRankRange.max;
  const preservesManualRange = hasEnteredRange && !matchesGeneratedRange;
  if (preservesManualRange) {
    level.rankRange = {
      min: Math.min(enteredMin, enteredMax),
      max: Math.max(enteredMin, enteredMax),
    };
  }

  const normalizedLevelName = String(level.name || "").trim().toLowerCase();
  const hasSecretEstimate = normalizedLevelName
    && editorEstimatedNames.some(name => String(name || "").trim().toLowerCase() === normalizedLevelName);
  let range = LadderUtils.getEstimatedRankRange(
    level,
    Array.isArray(rawData) ? rawData : [],
    hasSecretEstimate ? editorEstimatedNames : [],
  );
  if (!range && Array.isArray(rawData) && rawData.length) {
    range = LadderUtils.getEstimatedRankRange(level, rawData, []);
  }
  if (range) {
    const { min, max } = range;
    const estimatedRank = range.estimatedRank ?? Math.round((min + max) / 2);
    if (!preservesManualRange) {
      document.getElementById("f-rank-min").value = min;
      document.getElementById("f-rank-max").value = max;
      editorEstimatedRankRange = { min, max };
    }
    document.getElementById("f-rank").value = Math.round(estimatedRank);
    renderRankEstimateBasis(level, hasSecretEstimate);
    return;
  }

  const tier = String(level.tier || "").trim().toLowerCase();
  if (rangeValidation.range) {
    document.getElementById("f-rank").value = Math.round(
      (rangeValidation.range.min + rangeValidation.range.max) / 2,
    );
    renderRankEstimateBasis(level, false);
    return;
  }

  alert(tier ? `No ranked levels found in the ${tier} tier.` : "Select a tier or enter both placement bounds first.");
}

window.estimateRankFromLevel = estimateRankFromLevel;

function getEditorData() {
  return editingSource === "verifications" ? window.verifications : rawData;
}

function getEditorDataSourceName() {
  return editingSource === "verifications" ? "verifications.json" : "levels.json";
}

function getEditorDraftState() {
  const currentData = getEditorData();
  const baseline = editorBaselineData || editorRemoteBaseline;
  const currentSignature = EditorStateUtils.buildDataSignature(currentData || []);
  const baselineSignature = baseline ? baseline.signature : null;
  return {
    currentData,
    currentSignature,
    baselineSignature,
    hasConflict: Boolean(baselineSignature && baselineSignature !== currentSignature),
  };
}

function syncEditorConflictState() {
  const state = getEditorDraftState();
  editorBaselineData = editorRemoteBaseline;
  editorLastSavedSnapshot = editorRemoteBaseline;
  editorHasLocalChanges = Boolean(state.baselineSignature && state.baselineSignature !== state.currentSignature);
  editorConflictNoticeShown = false;
}

function showEditorConflictNotice() {
  if (editorConflictNoticeShown) return;
  editorConflictNoticeShown = true;
  const message = `This editor has unsaved local changes and ${getEditorDataSourceName()} was changed elsewhere. Publishing now may overwrite the newer file.`;
  alert(message);
}

async function checkEditorConflictBeforeExit() {
  const state = getEditorDraftState();
  if (state.hasConflict) {
    showEditorConflictNotice();
    return false;
  }

  const source = editingSource === "verifications" ? "verifications" : "levels";
  const baseline = editorRemoteBaseline || editorBaselineData;
  if (!baseline) return true;

  try {
    const response = await fetchWithTimeout(source === "verifications" ? "data/verifications.json" : "data/levels.json", 10000, "no-cache");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const remoteData = await response.json();
    if (!Array.isArray(remoteData)) {
      throw new TypeError(`${getEditorDataSourceName()} must contain a JSON array`);
    }
    const remoteSignature = EditorStateUtils.buildDataSignature(remoteData || []);
    if (remoteSignature !== baseline.signature) {
      showEditorConflictNotice();
      return false;
    }
  } catch (err) {
    console.warn("Unable to verify editor source freshness", err);
  }

  return true;
}

function persistEditorDraftState() {
  const currentData = getEditorData();
  const snapshot = EditorStateUtils.createEditorSnapshot(currentData || [], editingSource);
  editorLastSavedSnapshot = snapshot;
  editorBaselineData = snapshot;
  localStorage.setItem("pml_editor_draft_state", JSON.stringify(snapshot));
}

function restoreEditorDraftState() {
  const raw = localStorage.getItem("pml_editor_draft_state");
  if (!raw) return;
  try {
    const snapshot = JSON.parse(raw);
    editorLastSavedSnapshot = snapshot;
    editorBaselineData = snapshot;
    return snapshot;
  } catch (err) {
    return null;
  }
}

async function refreshEditorRemoteBaseline() {
  const source = editingSource === "verifications" ? "verifications" : "levels";
  const url = source === "verifications" ? "data/verifications.json" : "data/levels.json";

  try {
    const response = await fetchWithTimeout(url, 10000, "no-cache");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const remoteData = await response.json();
    if (!Array.isArray(remoteData)) {
      throw new TypeError(`${url} must contain a JSON array`);
    }
    persistEditorRemoteBaseline(remoteData || [], source);
    return remoteData;
  } catch (err) {
    console.warn(`Unable to refresh ${url} baseline`, err);
    return null;
  }
}

function openEditMenu() {
  window.editorSessionActive = true;
  const modal = document.getElementById("edit-modal");
  modal.classList.add("open");
  document.body.style.overflow = "hidden";
  document.getElementById("reset-notice").classList.remove("show");

  showEditView("list");
  loadEditorRemoteBaseline();
  restoreEditorDraftState();
  refreshEditorRemoteBaseline().finally(() => {
    syncEditorConflictState();
  });

  if (!dataReady) {
    setTimeout(renderEditTable, 50);
  } else {
    renderEditTable();
  }
}

async function closeEditMenu() {
  const canClose = await checkEditorConflictBeforeExit();
  if (!canClose) {
    return;
  }
  document.getElementById("edit-modal").classList.remove("open");
  document.body.style.overflow = "";
}

function showEditView(name) {
  document.querySelectorAll(".edit-view").forEach((v) => v.classList.remove("active"));
  document.getElementById("edit-view-" + name).classList.add("active");
}

function renderEditTable() {
  const data = getEditorData();

  const tbody = document.getElementById("edit-table-body");

  if (!data.length) {
    const msg = editingSource === "verifications" ? "No verifications loaded" : "No data loaded";
    tbody.innerHTML =
      `<tr><td colspan="12" class="empty-state" style="padding:24px">${msg}</td></tr>`;
    renderPublishBanner();
    return;
  }

  tbody.innerHTML = data
    .map((item, i) => {
      const normalizedItem = normalizeEditorItem(item, i + 1);
      return `
      <tr draggable="true" data-index="${i}" ondragstart="dragStart(event,${i})" ondragover="dragOver(event,${i})" ondrop="dropRow(event,${i})" ondragleave="dragLeave(event)">
        <td><span class="drag-handle">⠿</span></td>
        <td class="rank-td">${normalizedItem.rank ?? "N/A"}</td>
        <td class="name-td">${escapeEditorText(normalizedItem.name || "N/A")}</td>
        <td class="creator-td">${escapeEditorText(normalizedItem.creators || "N/A")}</td>
        <td class="tier-td">${escapeEditorText(editingSource === "verifications" ? normalizedItem.tier || "N/A" : "N/A")}</td>
        <td class="id-td">${escapeEditorText(normalizedItem.id || "N/A")}</td>
        <td class="length-td">${escapeEditorText(normalizedItem.length || "N/A")}</td>
        <td class="tps-td">${escapeEditorText(normalizedItem.tps || "N/A")}</td>
        <td class="precision-td">${escapeEditorText(normalizedItem.precision || "N/A")}</td>
        <td class="ia-per-second-td">${escapeEditorText(normalizedItem.iaPerSecond || "N/A")}</td>
        <td class="victors-td">${(normalizedItem.victors || []).length}</td>
        <td class="actions-td">
          <button class="ebtn ebtn-ghost ebtn-sm" onclick="openLevelForm(${i})">Edit</button>
          <button class="ebtn ebtn-red ebtn-sm" onclick="deleteLevel(${i})">Delete</button>
        </td>
      </tr>
    `;
    })
    .join("");

  renderPublishBanner();
}

function getUnpublishedChangeState(currentSignature = null) {
  const data = getEditorData();
  const signature = currentSignature || EditorStateUtils.buildDataSignature(data || []);
  const lastPublished = getLastPublishedSignature();
  return {
    currentSignature: signature,
    lastPublished,
    hasUnpublished: lastPublished !== null && lastPublished !== signature,
  };
}

function ensurePublishBanner() {
  let banner = document.getElementById("publish-status-banner");
  if (banner) return banner;
  const modal = document.getElementById("edit-modal");
  if (!modal) return null;
  banner = document.createElement("div");
  banner.id = "publish-status-banner";
  banner.style.cssText =
    "position:sticky;top:0;z-index:9999;padding:12px 16px;font-weight:700;text-align:center;";
  modal.prepend(banner);
  return banner;
}

function renderPublishBanner(currentSignature = null) {
  const banner = ensurePublishBanner();
  if (!banner) return;
  const state = getUnpublishedChangeState(currentSignature);
  if (state.hasUnpublished) {
    banner.style.background = "#b91c1c";
    banner.style.color = "#fff";
    banner.textContent =
      "⚠ UNPUBLISHED CHANGES - nothing here is live. Click Export, then paste over the file in your repo and deploy.";
    banner.style.display = "block";
  } else {
    banner.style.background = "#166534";
    banner.style.color = "#fff";
    banner.textContent =
      "No changes since last export. Still confirm the file was actually redeployed - export alone does not publish.";
    banner.style.display = "block";
  }
}
window.renderPublishBanner = renderPublishBanner;

function loadEditorEstimatedNames() {
  if (editorEstimatedNamesPromise) return editorEstimatedNamesPromise;

  editorEstimatedNamesPromise = fetchWithTimeout("data/secret.txt")
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    })
    .then((text) => {
      editorEstimatedNames = text
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean);
    })
    .catch((error) => {
      console.warn("Unable to load secret.txt for estimated rank ranges", error);
    });

  return editorEstimatedNamesPromise;
}

window.addEventListener("beforeunload", (e) => {
  persistCurrentEditorData();
  persistEditorDraftState();
  if (window.editorSessionActive && getUnpublishedChangeState().hasUnpublished) {
    e.preventDefault();
    e.returnValue = "";
  }
});

function openEditMenu() {
  window.editorSessionActive = true;
  const modal = document.getElementById("edit-modal");
  modal.classList.add("open");
  document.body.style.overflow = "hidden";
  document.getElementById("reset-notice").classList.remove("show");

  showEditView("list");
  loadEditorEstimatedNames();
  loadEditorRemoteBaseline();
  restoreEditorDraftState();
  refreshEditorRemoteBaseline().finally(() => {
    syncEditorConflictState();
    renderPublishBanner();
  });

  if (!dataReady) {
    setTimeout(renderEditTable, 50);
  } else {
    renderEditTable();
  }
}

async function closeEditMenu() {
  const canClose = await checkEditorConflictBeforeExit();
  if (!canClose) {
    return;
  }

  const publishState = getUnpublishedChangeState();
  if (publishState.hasUnpublished) {
    const leaveAnyway = confirm(
      "You have changes that were never exported and published. Closing now means these edits exist only in this browser and no one else will ever see them unless you export and deploy them.\n\nClose anyway and lose the publish reminder?"
    );
    if (!leaveAnyway) return;
  }

  document.getElementById("edit-modal").classList.remove("open");
  document.body.style.overflow = "";
}

function dragStart(e, index) {
  dragSrcIndex = index;
  e.currentTarget.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move";
}

function dragOver(e, index) {
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  document.querySelectorAll("#edit-table-body tr").forEach((r) => r.classList.remove("drag-over"));
  e.currentTarget.classList.add("drag-over");
}

function dragLeave(e) {
  e.currentTarget.classList.remove("drag-over");
}

function dropRow(e, targetIndex) {
  e.preventDefault();
  if (dragSrcIndex === null || dragSrcIndex === targetIndex) return;
  const data = getEditorData();
  const moved = data.splice(dragSrcIndex, 1)[0];
  data.splice(targetIndex, 0, moved);
  if (editingSource !== "verifications") {
    data.forEach((item, i) => {
      item.rank = i + 1;
    });
  }
  document.querySelectorAll("#edit-table-body tr").forEach((r) => {
    r.classList.remove("dragging");
    r.classList.remove("drag-over");
  });
  dragSrcIndex = null;
  persistEditorDraftState();
  saveAndRefresh({ flash: false });
  renderEditTable();
}

function deleteLevel(index) {
  const data = getEditorData();
  if (index < 0 || index >= data.length) {
    alert("Level not found");
    return;
  }
  if (!confirm(`Delete "${data[index].name}"?`)) return;
  data.splice(index, 1);
  if (editingSource !== "verifications") {
    data.forEach((item, i) => {
      item.rank = i + 1;
    });
  }
  persistEditorDraftState();
  saveAndRefresh();
  renderEditTable();
}

function moveCurrentVerificationToMain() {
  if (editingIndex === -1) {
    alert("Save the verification before moving it to the main list.");
    return;
  }
  moveVerificationToMain(editingIndex);
}

function moveVerificationToMain(index) {
  if (editingSource !== "verifications") {
    alert("Switch to the Verifications Editor to move a level to the main list.");
    return;
  }

  const verificationData = window.verifications;
  if (!Array.isArray(verificationData) || index < 0 || index >= verificationData.length) {
    alert("Level not found.");
    return;
  }

  const verification = verificationData[index];
  const formItem = readLevelFormItem(verificationData, verification, false);
  if (!formItem) return;
  const normalizedItem = normalizeEditorItem(formItem, verificationData.length + 1);
  const normalizedName = normalizedItem.name.trim().toLowerCase();
  const levelId = normalizedItem.id.trim();
  const duplicate = rawData.find((level) => {
    const existingId = String(level.id || level.levelId || "").trim();
    const existingName = String(level.name || level.levelName || "").trim().toLowerCase();
    return (levelId && existingId === levelId) || (normalizedName && existingName === normalizedName);
  });

  if (duplicate) {
    alert(`"${normalizedItem.name}" is already in the main list.`);
    return;
  }

  const rank = rawData.length + 1;
  if (!confirm(`Move "${normalizedItem.name}" to the main list at rank ${rank}?`)) return;

  const victors = formItem.victors;
  const movedLevel = {
    rank,
    name: formItem.name,
    creators: formItem.creators,
    id: formItem.id,
    length: formItem.length,
    tps: formItem.tps,
    precision: formItem.precision,
    ratio: formItem.ratio,
    tags: formItem.tags,
    tagOverrides: formItem.tagOverrides,
    showcaseVideo: formItem.showcaseVideo,
    image: formItem.image,
    victors,
    scoringBaseline: createScoringBaseline(victors, verification.scoringBaseline, victors),
    packs: formItem.packs,
  };

  verificationData.splice(index, 1);
  rawData.push(movedLevel);
  rawData.forEach((level, levelIndex) => {
    level.rank = levelIndex + 1;
  });

  localStorage.setItem("pml_edit_data", JSON.stringify(rawData));
  localStorage.setItem("pml_verifications_data", JSON.stringify(verificationData));
  sessionStorage.removeItem("verifications-list");
  persistEditorDraftState();
  processRawData(rawData, { skipVerificationReload: true });
  saveAndRefresh({ skipRender: true });
  showEditView("list");
  renderEditTable();
  alert(
    `"${normalizedItem.name}" was moved to the main list at rank ${rank}. Export both files separately: export verifications.json from the Verifications Editor and levels.json from the Levels Editor.`
  );
}

function moveCurrentLevelToVerifications() {
  if (editingIndex === -1) {
    alert("Save the level before moving it to the unverified list.");
    return;
  }
  if (editingSource === "verifications") {
    alert("Switch to the Levels Editor to move a level to the unverified list.");
    return;
  }

  const verificationData = window.verifications;
  if (!Array.isArray(verificationData) || editingIndex < 0 || editingIndex >= rawData.length) {
    alert("Level not found.");
    return;
  }

  const level = rawData[editingIndex];
  const formItem = readLevelFormItem(rawData, level, false);
  if (!formItem) return;

  const normalizedName = formItem.name.trim().toLowerCase();
  const levelId = formItem.id.trim();
  const duplicate = verificationData.find((verification) => {
    const existingId = String(verification.id || verification.levelId || "").trim();
    const existingName = String(verification.name || verification.levelName || "").trim().toLowerCase();
    return (levelId && existingId === levelId) || (normalizedName && existingName === normalizedName);
  });
  if (duplicate) {
    alert(`"${formItem.name}" is already in the unverified list.`);
    return;
  }

  const rankInput = document.getElementById("f-unverified-rank").value.trim();
  const rank = rankInput ? Number(rankInput) : verificationData.length + 1;
  if (!Number.isInteger(rank) || rank < 1 || rank > verificationData.length + 1) {
    alert(`Unverified rank must be a whole number between 1 and ${verificationData.length + 1}, or left blank for the bottom.`);
    return;
  }
  const linkedVariants = rawData.filter((item, index) => (
    index !== editingIndex
    && normalizeEditorLevelName(item.variantOf) === normalizeEditorLevelName(level.name)
  ));
  const unlinkMessage = linkedVariants.length
    ? ` This will unlink ${linkedVariants.length} variant${linkedVariants.length === 1 ? "" : "s"} from it.`
    : "";
  if (!confirm(`Move "${formItem.name}" to the unverified list at rank ${rank}?${unlinkMessage}`)) return;
  linkedVariants.forEach((item) => {
    item.variantOf = "";
  });

  const movedVerification = {
    rank,
    name: formItem.name,
    creators: formItem.creators,
    id: formItem.id,
    length: formItem.length,
    tps: formItem.tps,
    precision: formItem.precision,
    iaPerSecond: formItem.iaPerSecond,
    ratio: formItem.ratio,
    tags: formItem.tags,
    tagOverrides: formItem.tagOverrides,
    showcaseVideo: formItem.showcaseVideo,
    image: formItem.image,
    tier: formItem.tier || level.tier || "",
    verificationStatus: formItem.victors.length ? "Pending" : "",
    victors: formItem.victors,
    packs: formItem.packs,
  };

  rawData.splice(editingIndex, 1);
  rawData.forEach((item, index) => {
    item.rank = index + 1;
  });
  verificationData.splice(rank - 1, 0, movedVerification);
  verificationData.forEach((item, index) => {
    item.rank = index + 1;
  });

  localStorage.setItem("pml_edit_data", JSON.stringify(rawData));
  localStorage.setItem("pml_verifications_data", JSON.stringify(verificationData));
  sessionStorage.removeItem("verifications-list");
  persistEditorDraftState();
  saveAndRefresh({ skipVerificationReload: true });
  showEditView("list");
  renderEditTable();
  alert(
    `"${formItem.name}" was moved to the unverified list at rank ${rank}. Export both files separately: export levels.json from the Levels Editor and verifications.json from the Verifications Editor.`
  );
}

function openLevelForm(index) {
  editingIndex = -1;
  editorEstimatedRankRange = null;
  const isNew = index === -1;

  document.getElementById("form-delete-btn").style.display = isNew ? "none" : "";
  const moveButton = document.getElementById("form-move-main-btn");
  if (moveButton) {
    moveButton.style.display = !isNew && editingSource === "verifications" ? "" : "none";
  }
  const moveUnverifiedButton = document.getElementById("form-move-unverified-btn");
  if (moveUnverifiedButton) {
    moveUnverifiedButton.style.display = !isNew && editingSource !== "verifications" ? "" : "none";
  }
  const moveUnverifiedRankGroup = document.getElementById("move-unverified-rank-group");
  if (moveUnverifiedRankGroup) {
    moveUnverifiedRankGroup.style.display = !isNew && editingSource !== "verifications" ? "" : "none";
  }
  const unverifiedRankInput = document.getElementById("f-unverified-rank");
  if (unverifiedRankInput) {
    unverifiedRankInput.value = "";
    unverifiedRankInput.max = String((Array.isArray(window.verifications) ? window.verifications.length : 0) + 1);
  }

  const data = getEditorData();
  updateEditorTierVisibility();
  document.getElementById("tier-field-group").style.display = editingSource === "verifications" ? "block" : "none";

  let item;
  if (isNew) {
    document.getElementById("form-title").textContent = "Add Level";
    item = {
      rank: data.length + 1,
      name: "",
      creators: "",
      id: "",
      variantOf: "",
      length: "",
      tps: "",
      precision: "",
      iaPerSecond: "",
      ratio: "",
      tags: [],
      tagOverrides: {},
      showcaseVideo: "",
      image: "",
      victors: [],
    };
  } else {
    if (index < 0 || index >= data.length) {
      alert("Level not found");
      return;
    }
    editingIndex = index;
    const existingName = normalizeEditorItem(data[index], data.length + 1).name || "Untitled";
    document.getElementById("form-title").textContent = `Editing: ${existingName}`;
    item = normalizeEditorItem(data[index], data.length + 1);
  }

  const normalizedItem = normalizeEditorItem(item, data.length + 1);

  document.getElementById("f-name").value = normalizedItem.name || "";
  document.getElementById("f-creators").value = normalizedItem.creators || "";
  document.getElementById("f-id").value = normalizedItem.id || "";
  document.getElementById("f-variant-of").value = normalizedItem.variantOf || "";
  document.getElementById("f-rank").value = normalizedItem.rank || data.length + 1;
  document.getElementById("f-rank-min").value = normalizedItem.rankRange?.min || "";
  document.getElementById("f-rank-max").value = normalizedItem.rankRange?.max || "";
  editorEstimatedRankRange = normalizedItem.rankRange
    ? { ...normalizedItem.rankRange }
    : null;
  const estimateBasis = document.getElementById("rank-estimate-basis");
  if (estimateBasis) {
    estimateBasis.textContent = "";
    estimateBasis.classList.remove("visible");
  }
  document.getElementById("f-length").value = normalizedItem.length === "" ? "" : normalizedItem.length;
  document.getElementById("f-tps").value = normalizedItem.tps === 0 || normalizedItem.tps === "0" || normalizedItem.tps == null || normalizedItem.tps === "" ? "" : normalizedItem.tps;
  document.getElementById("f-precision").value = normalizedItem.precision || "";
  document.getElementById("f-ia-per-second").value = normalizedItem.iaPerSecond || "";
  document.getElementById("f-ratio").value = normalizedItem.ratio || "";
  document.getElementById("f-showcase").value = normalizedItem.showcaseVideo || "";
  document.getElementById("f-image").value = normalizedItem.image || "";
  document.getElementById("f-packs").value = (normalizedItem.packs || []).join(", ");
  renderLevelTagOptions(normalizedItem.tags, normalizedItem.tagOverrides);
  if (editingSource === "verifications") {
    document.getElementById("f-tier").value = normalizedItem.tier || "";
  } else {
    document.getElementById("f-tier").value = "";
  }

  document.getElementById("victors-list").innerHTML = "";
  (normalizedItem.victors || []).forEach(() => addVictorRow());

  const victorEntries = document.querySelectorAll(".victor-entry");
  (normalizedItem.victors || []).forEach((v, i) => {
    if (!victorEntries[i]) return;
    victorEntries[i].querySelector('[data-field="name"]').value = v.name || "";
    victorEntries[i].querySelector('[data-field="date"]').value = v.date || "";
    victorEntries[i].querySelector('[data-field="time"]').value = v.time || "";
    victorEntries[i].querySelector('[data-field="attempts"]').value = v.attempts || "";
    victorEntries[i].querySelector('[data-field="video"]').value =
      v.video || v.videoUrl || v.victorVideoUrl || "";
  });

  showEditView("form");
}

function addVictorRow() {
  const list = document.getElementById("victors-list");
  const num = list.children.length + 1;
  const div = document.createElement("div");
  div.className = "victor-entry";
  div.innerHTML = `
    <div class="victor-entry-header">
      <span class="victor-entry-num">VICTOR #${num}</span>
      <button class="ebtn ebtn-red ebtn-sm" style="margin-left:auto" onclick="this.closest('.victor-entry').remove(); renumberVictors()">Remove</button>
    </div>
    <div class="victor-entry-grid">
      <div class="form-group">
        <label class="form-label sm">Player Name</label>
        <input class="form-input sm" data-field="name" type="text" placeholder="Name">
      </div>
      <div class="form-group">
        <label class="form-label sm">Completion Date/Time (UTC)</label>
        <input class="form-input sm" data-field="date" type="text" placeholder="YYYY-MM-DD or YYYY-MM-DDTHH:mmZ">
      </div>
      <div class="form-group">
        <label class="form-label sm">Time</label>
        <input class="form-input sm" data-field="time" type="text" placeholder="1h 30m 0s">
      </div>
    </div>
    <div class="victor-entry-grid-2">
      <div class="form-group">
        <label class="form-label sm">Attempts</label>
        <input class="form-input sm" data-field="attempts" type="number" placeholder="0">
      </div>
      <div class="form-group">
        <label class="form-label sm">Video URL</label>
        <input class="form-input sm" data-field="video" type="text" placeholder="https://...">
      </div>
    </div>
  `;
  list.appendChild(div);
}

function renumberVictors() {
  document.querySelectorAll(".victor-entry").forEach((el, i) => {
    const label = el.querySelector(".victor-entry-num");
    if (label) label.textContent = `VICTOR #${i + 1}`;
  });
}

function createScoringBaseline(existingVictors, existingBaseline, submittedVictors) {
  const eligibleVictors = (victors) => (victors || []).filter(isEligibleVictor);
  const bestTime = (victors) => eligibleVictors(victors)
    .map((victor) => parseTimeToSeconds(victor.time))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
    .reduce((best, seconds) => best === null || seconds < best ? seconds : best, null);
  const bestAttempts = (victors) => eligibleVictors(victors)
    .map((victor) => Number(victor.attempts))
    .filter((attempts) => Number.isFinite(attempts) && attempts > 0)
    .reduce((best, attempts) => best === null || attempts < best ? attempts : best, null);
  const savedTime = Number(existingBaseline?.timeSeconds);
  const savedAttempts = Number(existingBaseline?.attempts);

  return {
    timeSeconds: Number.isFinite(savedTime) && savedTime > 0
      ? savedTime
      : (bestTime(existingVictors) ?? bestTime(submittedVictors)),
    attempts: Number.isFinite(savedAttempts) && savedAttempts > 0
      ? savedAttempts
      : (bestAttempts(existingVictors) ?? bestAttempts(submittedVictors)),
  };
}

function readLevelFormItem(data, existingItem, validateRankRange = true) {
  const currentIndex = editingIndex;
  const name = document.getElementById("f-name").value.trim();
  if (!name) {
    alert("Level name is required.");
    return null;
  }

  const id = document.getElementById("f-id").value.trim();
  if (!id) {
    alert("Level ID is required.");
    return null;
  }

  const victors = Array.from(document.querySelectorAll(".victor-entry")).map((el) => ({
    name: el.querySelector('[data-field="name"]').value.trim(),
    date: el.querySelector('[data-field="date"]').value.trim(),
    time: el.querySelector('[data-field="time"]').value.trim(),
    attempts: parseInt(el.querySelector('[data-field="attempts"]').value) || 0,
    video: el.querySelector('[data-field="video"]').value.trim(),
  }));

  const tpsInput = document.getElementById("f-tps").value.trim();
  const parsedTps = tpsInput === "" || Number(tpsInput) === 0 ? "" : Number.parseFloat(tpsInput);
  const lengthInput = document.getElementById("f-length").value.trim();
  const parsedLength = parseDurationToSeconds(lengthInput) ?? Number(lengthInput);
  const precisionInput = document.getElementById("f-precision").value.trim();
  const parsedPrecision = precisionInput === "" ? "" : Number.parseFloat(precisionInput);
  const iaPerSecondInput = document.getElementById("f-ia-per-second").value.trim();
  const parsedIaPerSecond = iaPerSecondInput === "" ? "" : Number.parseFloat(iaPerSecondInput);
  let variantOf = String(existingItem?.variantOf || "").trim();
  if (editingSource !== "verifications") {
    variantOf = document.getElementById("f-variant-of").value.trim();

    if (variantOf) {
      const variantParentKey = normalizeEditorLevelName(variantOf);
      if (variantParentKey === normalizeEditorLevelName(name)) {
        alert("A level cannot be a variant of itself.");
        return null;
      }

      const parentIndex = data.findIndex((candidate, index) => (
        index !== currentIndex
        && normalizeEditorLevelName(normalizeEditorItem(candidate, index + 1).name) === variantParentKey
      ));
      if (parentIndex === -1) {
        alert("Choose an existing level as the variant parent.");
        return null;
      }
      if (normalizeEditorItem(data[parentIndex], parentIndex + 1).variantOf) {
        alert("A variant cannot be used as a variant parent. Choose a base level instead.");
        return null;
      }

      const currentNameKey = normalizeEditorLevelName(existingItem?.name);
      const hasVariants = currentNameKey && data.some((candidate, index) => (
        index !== currentIndex
        && normalizeEditorLevelName(candidate.variantOf) === currentNameKey
      ));
      if (hasVariants) {
        alert("Reassign this level's variants before making it a variant.");
        return null;
      }
    }
  }

  const item = {
    rank: parseInt(document.getElementById("f-rank").value) || data.length + 1,
    name,
    creators: document.getElementById("f-creators").value.trim(),
    id,
    length: Number.isFinite(parsedLength) && parsedLength > 0 ? formatSecondsAsDuration(parsedLength) : "",
    tps: Number.isFinite(parsedTps) ? parsedTps : "",
    precision: Number.isFinite(parsedPrecision) && parsedPrecision > 0 ? parsedPrecision : "",
    iaPerSecond: Number.isFinite(parsedIaPerSecond) && parsedIaPerSecond > 0 ? parsedIaPerSecond : "",
    ratio: document.getElementById("f-ratio").value.trim(),
    ...readLevelTagSelectionsFromForm(),
    showcaseVideo: document.getElementById("f-showcase").value.trim(),
    image: document.getElementById("f-image").value.trim(),
    packs: [...new Set(document.getElementById("f-packs").value.split(",").map((pack) => pack.trim()).filter(Boolean))],
    victors,
  };
  if (variantOf) item.variantOf = variantOf;

  if (editingSource === "verifications") {
    item.tier = document.getElementById("f-tier").value;
    item.verificationStatus = existingItem?.verificationStatus || (victors.length ? "Pending" : "");
    if (validateRankRange) {
      const listSize = currentIndex === -1 ? data.length + 1 : data.length;
      const rangeValidation = validateEditorRankRange(listSize);
      if (!rangeValidation.valid) return null;
      if (rangeValidation.range) item.rankRange = rangeValidation.range;
    }
  } else if (currentIndex !== -1) {
    item.tier = existingItem.tier;
  }

  if (editingSource !== "verifications") {
    item.scoringBaseline = createScoringBaseline(
      existingItem?.victors,
      existingItem?.scoringBaseline,
      victors,
    );
  }

  return item;
}

function saveLevelForm() {
  const data = getEditorData();
  const currentIndex = editingIndex;
  const existingItem = currentIndex === -1 ? null : data[currentIndex];
  const item = readLevelFormItem(data, existingItem);
  if (!item) return;

  const existingIndex = data.findIndex(l => l.id === item.id);
  if (existingIndex !== -1 && existingIndex !== currentIndex) {
    console.warn("Duplicate level ID detected while saving; continuing with save.", {
      id: item.id,
      existingIndex,
      currentIndex,
    });
    alert("A level with this ID already exists. Saving anyway.");
  }

  if (editingSource !== "verifications" && existingItem) {
    const oldName = normalizeEditorLevelName(existingItem.name);
    if (oldName && oldName !== normalizeEditorLevelName(item.name)) {
      data.forEach((candidate, index) => {
        if (index !== currentIndex && normalizeEditorLevelName(candidate.variantOf) === oldName) {
          candidate.variantOf = item.name;
        }
      });
    }
  }

  if (editingSource !== "verifications") {
    const requestedRank = Math.max(1, item.rank);
    if (currentIndex !== -1) {
      data.splice(currentIndex, 1);
    }
    data.sort((a, b) => (a.rank || 999) - (b.rank || 999));
    data.splice(Math.min(requestedRank - 1, data.length), 0, item);
    data.forEach((d, i) => {
      d.rank = i + 1;
    });
  } else {
    if (currentIndex === -1) {
      data.push(item);
    } else {
      data[currentIndex] = item;
    }
    data.sort((a, b) => (a.rank || 999) - (b.rank || 999));
  }

  persistEditorDraftState();
  saveAndRefresh();
  showEditView("list");
  renderEditTable();
}

function deleteCurrentLevel() {
  if (editingIndex === -1) return;
  const data = getEditorData();
  if (editingIndex < 0 || editingIndex >= data.length) {
    alert("Level not found.");
    return;
  }
  const deletedLevel = data[editingIndex];
  const deletedNameKey = normalizeEditorLevelName(deletedLevel.name);
  const linkedVariants = editingSource === "verifications"
    ? []
    : data.filter((item, index) => (
      index !== editingIndex && normalizeEditorLevelName(item.variantOf) === deletedNameKey
    ));
  const deleteMessage = linkedVariants.length
    ? `Delete "${deletedLevel.name}" and unlink its ${linkedVariants.length} variant${linkedVariants.length === 1 ? "" : "s"}?`
    : `Delete "${deletedLevel.name}"?`;
  if (!confirm(deleteMessage)) return;
  linkedVariants.forEach((item) => {
    item.variantOf = "";
  });
  data.splice(editingIndex, 1);
  if (editingSource !== "verifications") {
    data.forEach((item, i) => {
      item.rank = i + 1;
    });
  }
  persistEditorDraftState();
  saveAndRefresh();
  showEditView("list");
  renderEditTable();
}