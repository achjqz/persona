import { isPagePrompt } from "../../runtime-sdk/index.js";
import { MCP_SERVER_NAMES } from "../../runtime-sdk/lib/compat.js";
import { backgroundNotice, backgroundStart, isFailedPlannerStep, toolName } from "./background.js";
import { fileTagPattern } from "./compat.js";
import { abortErr, beginHighWork, externalOutputMetaOf, itemWeight, makeWorkCtrl, normalizePriority, promoteWorkCtrl, stepWeight, stepsWeightRange } from "./map.js";

// Match the literal truncation notice in saved transcripts.
const NAV_CLIPPED_NOTE_RE = /\n?…（已截断(?:，点开看全文)?，共 \d+ 字节）/g;
const NAV_INDEX_META_RE = /<ADDITIONAL_METADATA\b[^<>]*>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi;
const NAV_INDEX_FEEDBACK_RE = /<persona-view-errors\b[^<>]*>[\s\S]*?(?:<\/persona-view-errors>|$)/gi;
const NAV_INDEX_REMINDER_RE = /<system-reminder\b[^<>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi;
const NAV_INDEX_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const NAV_INDEX_PHOTO_RE = /<attached_images>[\s\S]*?(?:<\/attached_images>|$)/gi;
const NAV_INDEX_FILE_RE = new RegExp(`<${fileTagPattern}\\b[^<>]*(?:>|$)(?:\\s*<\\/${fileTagPattern}>)?`, "gi");
const NAV_INDEX_INLINE_IMG_RE = /!\[(?:[^\]!\r\n]|!(?!\[))*\](?:\([^\r\n)]*(?:\)|$)|\[[^\]\r\n]*\])|<img\b[^<>]*(?:>|$)/gi;
const NAV_INDEX_DATA_IMG_RE = /\bdata:image\/[^\s<>'")]+/gi;
const NAV_REPLY_PLACEHOLDERS = new Set(["no response requested", "(no content)", "no content", "[no content]"]);

export function safeSliceUtf16(s, maxLen) {
  if (typeof s !== "string" || s.length <= maxLen) return s;
  let end = maxLen;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end--;
  return s.slice(0, end);
}

export function navExtractIndexProse(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let cleaned = raw;
  if (cleaned.includes("…（已截断")) cleaned = cleaned.replace(NAV_CLIPPED_NOTE_RE, "");
  if (cleaned.includes("<")) {
    const low = cleaned.toLowerCase();
    if (low.includes("<additional_metadata")) cleaned = cleaned.replace(NAV_INDEX_META_RE, "");
    if (low.includes("<persona-view-errors")) cleaned = cleaned.replace(NAV_INDEX_FEEDBACK_RE, "");
    if (low.includes("<system-reminder")) cleaned = cleaned.replace(NAV_INDEX_REMINDER_RE, "");
    if (low.includes("<attached_images>")) cleaned = cleaned.replace(NAV_INDEX_PHOTO_RE, "");
    if (low.includes("-file")) cleaned = cleaned.replace(NAV_INDEX_FILE_RE, "");
    if (cleaned.includes("<!--")) cleaned = cleaned.replace(NAV_INDEX_COMMENT_RE, "");
  }
  const lines = cleaned.split(/\r?\n/);
  const kept = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (!fenceChar) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed);
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        continue;
      }
      kept.push(lines[i]);
    } else {
      const closeRe = fenceChar === "`" ? /^`+\s*$/ : /^~+\s*$/;
      if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  let joined = kept.join("\n");
  if (joined.includes("![") || joined.includes("<")) joined = joined.replace(NAV_INDEX_INLINE_IMG_RE, " ");
  if (joined.includes(":")) joined = joined.replace(NAV_INDEX_DATA_IMG_RE, " ");
  const prose = joined.replace(/\s+/g, " ").trim();
  if (!prose) return "";
  let end = prose.length;
  while (end > 0 && ".。!！ ".includes(prose[end - 1])) end--;
  return end <= 24 && NAV_REPLY_PLACEHOLDERS.has(prose.slice(0, end).toLowerCase()) ? "" : prose;
}

export function boundNavAnswerText(raw, prose, maxLen) {
  if (raw.length <= maxLen) return raw;
  const head = safeSliceUtf16(raw, maxLen);
  return navExtractIndexProse(head).length >= Math.min(prose.length, 384) ? head : safeSliceUtf16(prose, maxLen);
}

const NAV_DECISION_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode", "ask_user"]);
const NAV_SUPERVISION_TOOLS = new Set(["notify_user", "ask_user", "supervision_finish", "task_review", "ask_escalate"]);
const NAV_MCP_SERVERS = new Set(MCP_SERVER_NAMES);
const NAV_AGY_MCP_RE = new RegExp(`^mcp_(?:${MCP_SERVER_NAMES.join("|")})(?:_[0-9a-fA-F]{8,16})?_([a-z][a-z0-9_]*)$`);

function navCanonicalToolName(name) {
  if (typeof name !== "string") return "";
  if (name.startsWith("mcp_") && !name.startsWith("mcp__")) {
    const m = NAV_AGY_MCP_RE.exec(name);
    if (m) return `mcp__persona__${m[1]}`;
  }
  return name;
}

function navHighlightToolKind(toolName) {
  const canon = navCanonicalToolName(toolName);
  if (!canon) return "";
  const idx = canon.lastIndexOf("__");
  const bare = idx >= 0 ? canon.slice(idx + 2) : canon;
  const isPersonaMcp = canon.startsWith("mcp__persona__") || canon.startsWith("mcp__persona_");
  if (!canon.startsWith("mcp__")) {
    if (NAV_SUPERVISION_TOOLS.has(canon)) return canon;
  } else {
    const rest = canon.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      const srv = rest.slice(0, sep).replace(/^plugin_/, "");
      const tool = rest.slice(sep + 2);
      if (tool && NAV_MCP_SERVERS.has(srv) && NAV_SUPERVISION_TOOLS.has(tool)) return tool;
    }
  }
  if (NAV_DECISION_TOOLS.has(canon) || (isPersonaMcp && NAV_DECISION_TOOLS.has(bare))) return bare;
  return "";
}

export function splitWindowItems(prefixItems, fullItems, fallbackCount) {
  if (!prefixItems.length) return fullItems;
  const lastBase = prefixItems[prefixItems.length - 1];
  if (fullItems[prefixItems.length - 1] === lastBase) {
    return fullItems.slice(prefixItems.length);
  }
  const idx = fullItems.lastIndexOf(lastBase);
  if (idx < 0) return fullItems.slice(fallbackCount);
  const prefixSet = new Set(prefixItems);
  const extra = [];
  for (let i = 0; i <= idx; i++) {
    if (!prefixSet.has(fullItems[i])) extra.push(fullItems[i]);
  }
  const tail = fullItems.slice(idx + 1);
  return extra.length ? extra.concat(tail) : tail;
}

export function extractNavItems(items, priorRelevantToolUseIds = null, priorTurnAnswers = { count: 0, chars: 0, hasNarration: false }) {
  const events = [];
  const answers = [];
  const relevantToolUseIds = new Set();
  const itemSeqById = new Map();
  const toolUseById = new Map();
  let turnAnswerCount = priorTurnAnswers.count || 0;
  let turnAnswerChars = priorTurnAnswers.chars || 0;
  let lastNarrationIdx = -1;
  let bytes = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it !== "object") continue;
    if (typeof it.id === "string" && it.id) {
      itemSeqById.set(it.id, it.seq);
      bytes += 64 + it.id.length * 2;
    }
    if (it.kind === "tool_use" && typeof it.tool_use_id === "string" && it.tool_use_id) {
      toolUseById.set(it.tool_use_id, { id: it.id, seq: it.seq });
      bytes += 80 + it.tool_use_id.length * 2;
      const hKind = navHighlightToolKind(it.tool_name);
      if (hKind) {
        relevantToolUseIds.add(it.tool_use_id);
        const compact = {
          id: it.id,
          seq: it.seq,
          role: it.role,
          kind: "tool_use",
          tool_name: it.tool_name,
          tool_use_id: it.tool_use_id,
          ...(it.wake ? { wake: true } : {}),
          ...(it.supervision_user ? { supervision_user: true } : {}),
          ...(it.fold?.supervision_user ? { fold: { supervision_user: true } } : {}),
        };
        if (hKind === "task_review" && it.tool_input && typeof it.tool_input === "object") {
          const ti = {};
          if (it.tool_input.verdict !== undefined) ti.verdict = it.tool_input.verdict;
          if (it.tool_input.user_check !== undefined) ti.user_check = it.tool_input.user_check;
          compact.tool_input = ti;
        }
        events.push(compact);
        bytes += itemWeight(compact);
      }
      continue;
    }
    if (it.kind === "tool_result" && typeof it.tool_use_id === "string" && it.tool_use_id &&
        (relevantToolUseIds.has(it.tool_use_id) || priorRelevantToolUseIds?.has(it.tool_use_id))) {
      const compact = {
        id: it.id,
        seq: it.seq,
        role: it.role,
        kind: "tool_result",
        tool_use_id: it.tool_use_id,
        ...(it.is_error ? { is_error: true } : {}),
        ...(typeof it.text === "string" ? { text: it.text } : {}),
        ...(it.wake ? { wake: true } : {}),
        ...(it.supervision_user ? { supervision_user: true } : {}),
        ...(it.fold?.supervision_user ? { fold: { supervision_user: true } } : {}),
      };
      events.push(compact);
      bytes += itemWeight(compact);
      continue;
    }
    if (it.role === "user" && (it.kind === "text" || it.kind === "image") && !it.tool_use_id) {
      turnAnswerCount = 0;
      turnAnswerChars = 0;
      lastNarrationIdx = -1;
      const compact = {
        id: it.id,
        seq: it.seq,
        role: "user",
        kind: it.kind,
        ...(it.ts ? { ts: it.ts } : {}),
        ...(typeof it.text === "string" ? { text: it.text } : {}),
        ...(it.full_size != null ? { full_size: it.full_size } : {}),
        ...(it.queued ? { queued: true } : {}),
        ...(it.wake ? { wake: true } : {}),
        ...(it.client_msg_id ? { client_msg_id: it.client_msg_id } : {}),
        ...(it.from ? { from: it.from } : {}),
        ...(it.source ? { source: it.source } : {}),
        ...(it.injected != null ? { injected: it.injected } : {}),
        ...(it.botmux ? { botmux: it.botmux } : {}),
        ...(it.supervision_user ? { supervision_user: true } : {}),
        ...(it.fold?.supervision_user ? { fold: { supervision_user: true } } : {}),
      };
      events.push(compact);
      bytes += itemWeight(compact);
      continue;
    }
    if (it.wake === true || it.supervision_user === true || it.fold?.supervision_user === true ||
        it.injected != null || it.source?.kind === "supervision") {
      if (it.wake === true) {
        turnAnswerCount = 0;
        turnAnswerChars = 0;
        lastNarrationIdx = -1;
      }
      const compact = {
        id: it.id,
        seq: it.seq,
        role: it.role,
        kind: it.kind,
        ...(typeof it.text === "string" ? { text: safeSliceUtf16(it.text, 4096) } : {}),
        ...(it.wake ? { wake: true } : {}),
        ...(it.supervision_user ? { supervision_user: true } : {}),
        ...(it.fold?.supervision_user ? { fold: { supervision_user: true } } : {}),
        ...(it.injected != null ? { injected: it.injected } : {}),
        ...(it.source ? { source: it.source } : {}),
      };
      events.push(compact);
      bytes += itemWeight(compact);
      continue;
    }
    if (it.role === "assistant" && it.kind === "text" && !it.tool_use_id && !it.from &&
        it.injected == null && !it.source && !it.supervision_user && !it.is_error &&
        typeof it.text === "string" && it.text.trim()) {
      const prose = navExtractIndexProse(it.text);
      if (!prose) continue;
      if (it.narration) {
        if (turnAnswerCount === 0) {
          const text = boundNavAnswerText(it.text, prose, 512);
          const compact = { id: it.id, seq: it.seq, role: "assistant", kind: "text", text, narration: true };
          if (lastNarrationIdx >= 0) {
            bytes -= itemWeight(answers[lastNarrationIdx]);
            answers[lastNarrationIdx] = compact;
          } else {
            lastNarrationIdx = answers.length;
            answers.push(compact);
          }
          bytes += itemWeight(compact);
        }
      } else if (turnAnswerCount < 4 && turnAnswerChars < 400) {
        const text = boundNavAnswerText(it.text, prose, 512);
        const compact = { id: it.id, seq: it.seq, role: "assistant", kind: "text", text };
        answers.push(compact);
        bytes += itemWeight(compact);
        turnAnswerCount++;
        turnAnswerChars += prose.length;
      }
    }
  }
  return {
    events,
    answers,
    relevantToolUseIds,
    itemSeqById,
    toolUseById,
    turnAnswers: { count: turnAnswerCount, chars: turnAnswerChars },
    bytes,
  };
}

export function buildCompactNavResponse(nav, params, history, closed) {
  const beforeSeq = typeof params?.before_seq === "number" && params.before_seq > 0 ? params.before_seq : 0;
  const metaOnly = params?.meta_only === true;
  const highlights = params?.highlights === true;
  const out = [];
  const emittedIds = new Set();
  const emittedToolUseIds = new Set();
  const includeEvent = (it) => {
    if (!it || (beforeSeq > 0 && !(it.seq < beforeSeq))) return;
    if (!highlights) {
      const isUser = it.role === "user" && (it.kind === "text" || it.kind === "image") && !it.tool_use_id;
      if (!isUser && !it.wake) return;
    }
    const copy = { ...it };
    if (it.tool_input && typeof it.tool_input === "object") copy.tool_input = { ...it.tool_input };
    if (it.fold && typeof it.fold === "object") copy.fold = { ...it.fold };
    out.push(copy);
    if (it.id) emittedIds.add(it.id);
    if (it.kind === "tool_use" && it.tool_use_id) emittedToolUseIds.add(it.tool_use_id);
  };
  for (let i = 0; i < nav.baseEvents.length; i++) includeEvent(nav.baseEvents[i]);
  for (let i = 0; i < nav.windowEvents.length; i++) includeEvent(nav.windowEvents[i]);
  if (!metaOnly) {
    const includeAns = (it) => {
      if (!it || (beforeSeq > 0 && !(it.seq < beforeSeq))) return;
      out.push({ ...it });
      if (it.id) emittedIds.add(it.id);
    };
    for (let i = 0; i < nav.baseAnswers.length; i++) includeAns(nav.baseAnswers[i]);
    for (let i = 0; i < nav.windowAnswers.length; i++) includeAns(nav.windowAnswers[i]);
  }
  if (highlights) {
    if (Array.isArray(params?.pending_tool_use_ids)) {
      for (const tid of params.pending_tool_use_ids) {
        if (typeof tid !== "string" || !tid || emittedToolUseIds.has(tid)) continue;
        const rec = nav.windowToolUseById.get(tid) ?? nav.baseToolUseById.get(tid);
        if (rec && (!(beforeSeq > 0) || rec.seq < beforeSeq)) {
          out.push({ id: rec.id, seq: rec.seq, role: "assistant", kind: "tool_use", tool_use_id: tid });
          emittedToolUseIds.add(tid);
          if (rec.id) emittedIds.add(rec.id);
        }
      }
    }
    if (Array.isArray(params?.starred_item_ids)) {
      for (const sid of params.starred_item_ids) {
        if (typeof sid !== "string" || !sid || emittedIds.has(sid)) continue;
        const seq = nav.windowItemSeqById.get(sid) ?? nav.baseItemSeqById.get(sid);
        if (typeof seq === "number" && (!(beforeSeq > 0) || seq < beforeSeq)) {
          out.push({ id: sid, seq, role: "assistant", kind: "text" });
          emittedIds.add(sid);
        }
      }
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  const to_seq = beforeSeq > 0 ? (out.at(-1)?.seq ?? 0) : nav.toSeq;
  return {
    items: out,
    has_more: false,
    user_inputs_compact: true,
    to_seq,
    history,
    ...(closed ? { closed: true } : {}),
  };
}

export function projectCompactNavItems(allItems, params, history, toSeq, closed) {
  const ext = extractNavItems(allItems);
  return buildCompactNavResponse({
    baseEvents: ext.events,
    baseAnswers: ext.answers,
    baseItemSeqById: ext.itemSeqById,
    baseToolUseById: ext.toolUseById,
    windowEvents: [],
    windowAnswers: [],
    windowItemSeqById: new Map(),
    windowToolUseById: new Map(),
    toSeq,
  }, params, history, closed);
}

const MAX_ROLLING_TAIL_ITEMS = 4000;
const SOFT_ROLLING_TAIL_ENTRY_BYTES = 4 * 1024 * 1024;
export const MAX_ROLLING_TAIL_ENTRY_BYTES = 16 * 1024 * 1024;
const ROLLING_TAIL_TARGET_TURNS = 10;
const ROLLING_TAIL_TARGET_TURN_ITEMS = 2000;
const ROLLING_SLIDE_STEPS = 64;
const ROLLING_SLIDE_BYTES = 512 * 1024;
export const MAX_ROLLING_WINDOW_BYTES = 2 * 1024 * 1024;

export function stepEvidenceToTranscriptEvidence(meta) {
  return {
    empty: meta.count === 0,
    last: meta.lastStateStep && {
      index: meta.lastStateStep.index,
      type: meta.lastStateStep.type,
      failed: meta.lastTurnFailed || meta.lastStateStep.statusFailed,
      completed: meta.lastStateStep.completed,
    },
  };
}

export function missingNativeTailFromMeta(meta, count) {
  if (!Number.isInteger(count) || count <= 0) return [];
  const dense = meta.denseEnd || 0;
  if (dense >= count) return [];
  const first = Math.max(0, count - 8);
  if (meta.count > meta.recentIndices.length && meta.recentIndices[0] > first) return [first];
  const have = new Set(meta.recentIndices);
  const out = [];
  for (let idx = first; idx < count; idx++) if (idx >= dense && !have.has(idx)) out.push(idx);
  return out;
}

function isTailUserBoundary(items, i) {
  const it = items[i];
  if (!it || it.role !== "user" || (it.kind !== "text" && it.kind !== "image")) return false;
  const prev = items[i - 1];
  return !(prev?.role === "user" && (prev?.kind === "text" || prev?.kind === "image") && prev?.seq === it.seq);
}

export function trimTailItems(items, maxBytes, prev = {}, { softBytes = maxBytes, shared } = {}) {
  let first = items.length;
  let count = 0;
  let totalBytes = 0;
  let tailPrompts = 0;
  while (first > 0 && count < MAX_ROLLING_TAIL_ITEMS) {
    const seq = items[first - 1]?.seq;
    let start = first;
    let groupBytes = 0;
    while (start > 0 && items[start - 1]?.seq === seq) {
      start--;
      groupBytes += (shared ? 8 : 0) + (shared?.has(items[start]) ? 0 : itemWeight(items[start]));
    }
    const groupLen = first - start;
    if (totalBytes + groupBytes > maxBytes || (count && count + groupLen > MAX_ROLLING_TAIL_ITEMS)) break;
    if (count > 0 && totalBytes + groupBytes > softBytes &&
        (tailPrompts >= ROLLING_TAIL_TARGET_TURNS || count >= ROLLING_TAIL_TARGET_TURN_ITEMS)) {
      break;
    }
    for (let k = start; k < first; k++) {
      if (isTailUserBoundary(items, k) && isPagePrompt(items[k])) tailPrompts++;
    }
    first = start;
    count += groupLen;
    totalBytes += groupBytes;
  }
  const tail = first === 0 ? items : items.slice(first);
  const complete = (prev.complete ?? true) && first === 0;
  let { prefixMaxSeq = 0, minSeq = Infinity, prefixPagePrompts = 0 } = prev;
  let lastDroppedPrompt = -1;
  for (let i = 0; i < first; i++) {
    const it = items[i];
    const s = it?.seq;
    if (typeof s === "number") {
      if (s > prefixMaxSeq) prefixMaxSeq = s;
      if (s < minSeq) minSeq = s;
    }
    if (isTailUserBoundary(items, i) && isPagePrompt(it)) {
      prefixPagePrompts++;
      lastDroppedPrompt = i;
    }
  }
  const prefixPromptDistance = lastDroppedPrompt >= 0
    ? first - lastDroppedPrompt
    : (prev.prefixPromptDistance > 0 ? prev.prefixPromptDistance + first : 0);
  for (let i = 0; i < tail.length; i++) {
    const s = tail[i]?.seq;
    if (typeof s === "number" && s < minSeq) minSeq = s;
  }
  return { items: tail, complete, prefixMaxSeq, minSeq, prefixPagePrompts, prefixPromptDistance, bytes: totalBytes };
}

export function collectTailExtFiles(allItems, tailItems) {
  if (!Array.isArray(allItems) || !Array.isArray(tailItems) || !tailItems.length) return null;
  let map = null;
  const offset = allItems.length - tailItems.length;
  if (offset >= 0 && allItems[offset]?.id === tailItems[0]?.id &&
      allItems[allItems.length - 1]?.id === tailItems[tailItems.length - 1]?.id) {
    for (let i = offset; i < allItems.length; i++) {
      const it = allItems[i];
      const meta = externalOutputMetaOf(it);
      if (meta) (map ??= {})[it.id] = meta;
    }
    return map;
  }
  const ids = new Set();
  for (let i = 0; i < tailItems.length; i++) if (tailItems[i]?.id) ids.add(tailItems[i].id);
  for (let i = 0; i < allItems.length; i++) {
    const it = allItems[i];
    if (!ids.has(it?.id)) continue;
    const meta = externalOutputMetaOf(it);
    if (meta) (map ??= {})[it.id] = meta;
  }
  return map;
}

export function fitRollingTailEntry(baseItems, items, cursor, prev) {
  const overhead = 4096 + stepsWeightRange(cursor.windowSteps) + stepsWeightRange(cursor.trailingSteps);
  const avail = MAX_ROLLING_TAIL_ENTRY_BYTES - overhead;
  if (avail < 0) return null;
  const soft = Math.max(0, SOFT_ROLLING_TAIL_ENTRY_BYTES - overhead);
  const reserve = baseItems === items ? 0 :
    Math.min(Math.floor(avail / 16), Math.min(MAX_ROLLING_TAIL_ITEMS, baseItems.length) * 8);
  const full = trimTailItems(items, avail - reserve, prev, { softBytes: Math.max(0, soft - reserve) });
  if (baseItems === items) return { ...full, windowBase: full, bytes: overhead + full.bytes };

  const prefix = trimTailItems(baseItems, avail, prev, { softBytes: soft });
  const windowBase = trimTailItems(prefix.items, avail - full.bytes, prefix, { shared: new Set(full.items) });
  return { ...full, windowBase, bytes: overhead + full.bytes + windowBase.bytes };
}

export function tailWindowSlideOffset(committed, maxSteps = 32, maxBytes = 256 * 1024) {
  const totalBytes = stepsWeightRange(committed);
  if (committed.length <= ROLLING_SLIDE_STEPS && totalBytes <= ROLLING_SLIDE_BYTES) return 0;
  let keepStart = committed.length;
  let keepBytes = 0;
  while (keepStart > 0 && committed.length - keepStart < maxSteps) {
    const step = committed[keepStart - 1];
    if (!step || typeof step !== "object" || !Number.isInteger(step.step_index)) break;
    const w = stepWeight(step);
    if (keepBytes + w > maxBytes && committed.length - keepStart > 0) break;
    keepBytes += w;
    keepStart--;
  }
  while (keepStart > 0 && !Number.isInteger(committed[keepStart - 1]?.step_index)) keepStart--;
  if (totalBytes > MAX_ROLLING_WINDOW_BYTES) {
    while (keepStart < committed.length && stepsWeightRange(committed, keepStart) > MAX_ROLLING_WINDOW_BYTES) {
      keepStart++;
    }
    while (keepStart > 0 && !Number.isInteger(committed[keepStart - 1]?.step_index)) keepStart--;
  }
  if (keepStart <= 0) return 0;
  const baseIdx = committed[keepStart - 1]?.step_index;
  if (!Number.isInteger(baseIdx)) return 0;
  for (let i = keepStart; i < committed.length; i++) {
    if (Number.isInteger(committed[i]?.step_index) && !(baseIdx < committed[i].step_index)) return 0;
  }
  return keepStart;
}

export function findBlockByMaxSeq(blocks, seq) {
  let lo = 0, hi = blocks.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].maxStepSeq >= seq) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  if (ans < 0) return -1;
  while (ans < blocks.length && (blocks[ans].itemCount === 0 || blocks[ans].itemEndSeq < seq)) ans++;
  return ans < blocks.length ? ans : -1;
}

export function findLastBlockBeforeSeq(blocks, seq) {
  let lo = 0, hi = blocks.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = blocks[mid].itemStartSeq;
    if (s > 0 && s < seq) { ans = mid; lo = mid + 1; }
    else if (s === 0 && blocks[mid].minStepSeq < seq) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  while (ans >= 0 && blocks[ans].itemCount === 0) ans--;
  return ans;
}

export function findLastBlockAtOrBeforeSeq(blocks, seq) {
  let lo = 0, hi = blocks.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = blocks[mid].itemStartSeq;
    if (s > 0 && s <= seq) { ans = mid; lo = mid + 1; }
    else if (s === 0 && blocks[mid].minStepSeq <= seq) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  while (ans >= 0 && blocks[ans].itemCount === 0) ans--;
  return ans;
}

export function priorityName(prio) {
  return prio >= 3 ? "interactive" : prio === 2 ? "high" : prio === 0 ? "low" : "normal";
}

export function itemsPriority(params, ctx) {
  if (ctx?.priority) return ctx.priority;
  if (params?.after_seq != null && !(params.turns > 0) && !(params.before_seq > 0) &&
      !(params.through_seq > 0) && !params.fold_work && !params.user_inputs && !params.strict_read &&
      (params.after_seq === 0 || (params.limit ?? 0) >= 200)) {
    return "low";
  }
  if (params?.user_inputs || params?.before_seq > 0 || params?.through_seq > 0 || params?.strict_read) {
    return "high";
  }
  if (params?.turns > 0 || (params?.after_seq > 0 && (params.limit ?? 0) < 200) ||
      (!(params?.before_seq > 0) && params?.after_seq == null && !(params?.through_seq > 0))) {
    return "interactive";
  }
  return "high";
}

export async function joinCoalescedFlight(map, key, priority, signal, run, parentCtrl) {
  if (signal?.aborted) throw abortErr(signal);
  const reqPrio = normalizePriority(priority);
  const effPrio = Math.max(reqPrio, parentCtrl?.prio ?? 0);
  const endHigh = effPrio >= 2 ? beginHighWork() : null;
  let flight;
  try {
    flight = map.get(key);
    if (flight) {
      if (parentCtrl?.children) parentCtrl.children.add(flight.ctrl);
      promoteWorkCtrl(flight.ctrl, effPrio);
    } else {
      const ctrl = makeWorkCtrl(effPrio, undefined, parentCtrl);
      const entry = { ctrl, waiters: 0, settled: false, promise: null };
      entry.promise = Promise.resolve().then(() => run(ctrl)).finally(() => {
        entry.settled = true;
        ctrl.cleanup?.();
        if (map.get(key) === entry) map.delete(key);
      });
      entry.promise.catch(() => {});
      map.set(key, entry);
      flight = entry;
    }
    flight.waiters++;
    if (!signal) {
      try { return await flight.promise; }
      finally { flight.waiters--; }
    }
    return await new Promise((resolve, reject) => {
      let done = false;
      const leave = (aborted) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        if (--flight.waiters === 0 && !flight.settled && aborted) {
          if (map.get(key) === flight) map.delete(key);
          flight.ctrl.abort(signal.reason);
        }
      };
      const onAbort = () => { leave(true); reject(abortErr(signal)); };
      signal.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        val => { if (!done) { leave(false); resolve(val); } },
        err => { if (!done) { leave(false); reject(err); } },
      );
    });
  } finally {
    if (flight) parentCtrl?.children?.delete(flight.ctrl);
    endHigh?.();
  }
}

const BG_TOOL_NAMES = new Set(["manage_task", "manage_subagents", "schedule", "run_workflow", "invoke_subagent", "send_message"]);
const BG_PENDING_TOOL_NAMES = new Set(["manage_task", "manage_subagents", "invoke_subagent", "send_message"]);
const BG_TRACKED_TOOL_NAMES = new Set([...BG_TOOL_NAMES, "run_command"]);
const BG_END_NOTICE_RE = /\bTask id "([^"\n]+)" (?:was )?(finished|failed|canceled|cancelled|killed|stopped)\b/i;
const BG_TASK_MSG_LINE_RE = /^[ \t]*\[Message\] timestamp=\S+ sender=\S+ priority=\S+ content=/m;
const BG_GENERIC_HEADER_RE = /^(?:Created At: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\r?\nCompleted At: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})(?:\r?\n|$))+/;
const BG_TASK_DESC_RE = /^[ \t]*Task Description:[^\r\n]*/m;
const slimBgCache = new WeakMap();

function bgToolString(value) {
  if (typeof value !== "string") return "";
  if (value.startsWith('"')) try { return JSON.parse(value); } catch {}
  return value;
}

function slimBgToolCall(tc) {
  if (!tc || typeof tc !== "object") return tc;
  const name = toolName(tc.name);
  const args = tc.args;
  if (name === "schedule") {
    return args && typeof args === "object" && !Array.isArray(args)
      ? { name, args: {
          ...(args.CronExpression !== undefined ? { CronExpression: args.CronExpression } : {}),
          ...(args.DurationSeconds !== undefined ? { DurationSeconds: args.DurationSeconds } : {}),
          ...(args.TimerCondition !== undefined ? { TimerCondition: args.TimerCondition } : {}),
          ...(args.MaxIterations !== undefined ? { MaxIterations: args.MaxIterations } : {}),
        } }
      : { name, ...(args !== undefined ? { args } : {}) };
  }
  if (name === "manage_task") {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const slimArgs = {};
      if (args.Action !== undefined) slimArgs.Action = args.Action;
      if (args.TaskId !== undefined) slimArgs.TaskId = args.TaskId;
      for (const k of Object.keys(args)) {
        if (k !== "Action" && k !== "TaskId") { slimArgs._ = 1; break; }
      }
      return { name, args: slimArgs };
    }
    return { name, ...(args !== undefined ? { args } : {}) };
  }
  if (name === "manage_subagents") {
    return args && typeof args === "object" && !Array.isArray(args)
      ? { name, args: {
          ...(args.Action !== undefined ? { Action: args.Action } : {}),
          ...(args.ConversationIds !== undefined ? { ConversationIds: args.ConversationIds } : {}),
        } }
      : { name, ...(args !== undefined ? { args } : {}) };
  }
  if (name === "send_message") {
    return args && typeof args === "object" && !Array.isArray(args)
      ? { name, args: { ...(args.Recipient !== undefined ? { Recipient: args.Recipient } : {}), ...(args.recipient !== undefined ? { recipient: args.recipient } : {}) } }
      : { name, ...(args !== undefined ? { args } : {}) };
  }
  if (name === "run_command") {
    return args && typeof args === "object" && !Array.isArray(args)
      ? { name, args: { ...(args.CommandLine !== undefined ? { CommandLine: args.CommandLine } : {}), ...(args.command !== undefined ? { command: args.command } : {}), ...(args.IsDaemon !== undefined ? { IsDaemon: args.IsDaemon } : {}) } }
      : { name, ...(args !== undefined ? { args } : {}) };
  }
  return { name };
}

function slimBgPlanner(step, bgIndex) {
  const canCache = step.step_index === bgIndex;
  if (canCache) {
    const hit = slimBgCache.get(step);
    if (hit) return hit;
  }
  const slim = {
    step_index: bgIndex,
    type: "PLANNER_RESPONSE",
    created_at: step.created_at,
    tool_calls: step.tool_calls.map(slimBgToolCall),
    ...(step.truncated_fields ? { truncated_fields: step.truncated_fields } : {}),
  };
  if (canCache) slimBgCache.set(step, slim);
  return slim;
}

function dummyBgPlanner(bgIndex, callCount) {
  const calls = new Array(callCount);
  for (let i = 0; i < callCount; i++) calls[i] = { name: "_" };
  return { step_index: bgIndex, type: "PLANNER_RESPONSE", tool_calls: calls };
}

function slimBgGeneric(step, bgIndex, slotToolName = "", slotAction = "") {
  const canCache = step.step_index === bgIndex;
  if (canCache) {
    const hit = slimBgCache.get(step);
    if (hit && hit.slotToolName === slotToolName && hit.slotAction === slotAction) return hit.step;
  }
  let content = step.content;
  let trimmed = false;
  if (step[backgroundStart] && !BG_PENDING_TOOL_NAMES.has(slotToolName)) {
    if (typeof content === "string" && content.length > 0) {
      content = "";
      trimmed = true;
    }
  } else if (typeof content === "string" && content.length > 4096) {
    if (slotToolName === "manage_task" && slotAction === "status" && !step[backgroundStart] && !backgroundNotice(content)) {
      const hdr = content.startsWith("Created At: ") ? BG_GENERIC_HEADER_RE.exec(content) : null;
      const outIdx = hdr ? -1 : content.indexOf("\nOutput:\n");
      const keepEnd = hdr ? Math.min(content.length, hdr[0].length + 528)
        : (outIdx >= 0 && content.startsWith("Created At:") ? Math.min(content.length, outIdx + 9 + 512) : 1024);
      content = content.slice(0, keepEnd);
      trimmed = true;
    } else if (!BG_PENDING_TOOL_NAMES.has(slotToolName) && !step[backgroundStart]) {
      const desc = BG_TASK_DESC_RE.exec(content);
      if (desc && desc.index + desc[0].length > 1024) {
        content = desc.index < 1024 ? content.slice(0, desc.index + desc[0].length) : content.slice(0, 1024) + "\n" + desc[0];
      } else {
        content = content.slice(0, 1024);
      }
      trimmed = true;
    }
  }
  const res = !trimmed && step.step_index === bgIndex && !step.media ? step : (() => {
    const copy = {
      step_index: bgIndex,
      type: step.type,
      status: step.status,
      created_at: step.created_at,
      ...(step.updated_at !== undefined ? { updated_at: step.updated_at } : {}),
      ...(step.error !== undefined ? { error: step.error } : {}),
      ...(step.truncated_fields !== undefined ? { truncated_fields: step.truncated_fields } : {}),
      ...(content !== undefined ? { content } : {}),
    };
    if (step[backgroundStart]) Object.defineProperty(copy, backgroundStart, { value: step[backgroundStart] });
    return copy;
  })();
  if (canCache) slimBgCache.set(step, { slotToolName, slotAction, step: res });
  return res;
}

function slimBgSystem(step, bgIndex) {
  const canCache = step.step_index === bgIndex;
  if (canCache) {
    const hit = slimBgCache.get(step);
    if (hit) return hit;
  }
  let content = typeof step.content === "string" ? step.content : "";
  if (content.length > 4096) {
    const ranges = [[0, 1024], [content.length - 256, content.length]];
    const sysIdx = content.lastIndexOf("<SYSTEM_MESSAGE>");
    if (sysIdx >= 0) ranges.push([sysIdx, Math.min(content.length, sysIdx + 1024)]);
    const msgMatch = BG_TASK_MSG_LINE_RE.exec(content);
    if (msgMatch) ranges.push([msgMatch.index, Math.min(content.length, msgMatch.index + 1024)]);
    const noticeMatch = BG_END_NOTICE_RE.exec(content);
    if (noticeMatch) ranges.push([noticeMatch.index, noticeMatch.index + noticeMatch[0].length]);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      if (ranges[i][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[i][1]);
      else merged.push(ranges[i]);
    }
    content = merged.map(([s, e]) => content.slice(s, e)).join("\n");
  }
  const slim = { step_index: bgIndex, type: "SYSTEM_MESSAGE", created_at: step.created_at, content };
  if (canCache) slimBgCache.set(step, slim);
  return slim;
}

export function foldBgSteps(prev, steps, start = 0, end = steps.length) {
  let bgIndex = prev?.bgIndex ?? -1;
  let outSteps = prev ? prev.steps : [];
  let clonedSteps = !prev;
  let bytes = prev?.bytes ?? 0;
  const pendingPlanners = new Map();
  if (prev?.pendingPlanners?.size) {
    const refMap = new Map();
    for (const [k, v] of prev.pendingPlanners) {
      if (!v) { pendingPlanners.set(k, null); continue; }
      let ref = v.addedRef ? refMap.get(v.addedRef) : null;
      if (v.addedRef && !ref) { ref = { added: v.addedRef.added }; refMap.set(v.addedRef, ref); }
      pendingPlanners.set(k, { ...v, addedRef: ref });
    }
  }
  const ensureCloned = () => {
    if (!clonedSteps) { outSteps = outSteps.slice(); clonedSteps = true; }
  };
  const pushStep = (s) => {
    ensureCloned();
    outSteps.push(s);
    bytes += stepWeight(s);
  };
  const insertPlanner = (planner) => {
    ensureCloned();
    let at = outSteps.length;
    while (at > 0 && outSteps[at - 1].step_index > planner.step_index) at--;
    outSteps.splice(at, 0, planner);
    bytes += stepWeight(planner);
  };
  for (let i = start; i < end; i++) {
    const step = steps[i];
    bgIndex = Number.isInteger(step?.step_index) && step.step_index >= 0 ? step.step_index : bgIndex + 1;
    const slot = pendingPlanners.get(bgIndex);
    pendingPlanners.delete(bgIndex);
    if (!step || typeof step !== "object") continue;
    if (step.type === "PLANNER_RESPONSE") {
      if (isFailedPlannerStep(step)) continue;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : null;
      if (calls?.length) {
        let hasBgTool = false, hasTracked = false;
        for (let off = 0; off < calls.length; off++) {
          const name = toolName(calls[off]?.name);
          if (BG_TOOL_NAMES.has(name)) { hasBgTool = true; hasTracked = true; }
          else if (name === "run_command") hasTracked = true;
        }
        const slim = hasTracked ? slimBgPlanner(step, bgIndex) : null;
        const addedRef = { added: false };
        let needEmitCur = hasBgTool;
        for (let off = 0; off < calls.length; off++) {
          const target = bgIndex + 1 + off;
          if (pendingPlanners.has(target)) {
            const prevSlot = pendingPlanners.get(target);
            if (prevSlot && (hasTracked || prevSlot.planner || prevSlot.addedRef?.added)) {
              if (prevSlot.addedRef && !prevSlot.addedRef.added) {
                prevSlot.addedRef.added = true;
                insertPlanner(prevSlot.planner || dummyBgPlanner(prevSlot.stepIndex, prevSlot.callCount));
              }
              needEmitCur = true;
            }
            pendingPlanners.set(target, prevSlot
              ? { collided: true, stepIndex: prevSlot.stepIndex, callCount: prevSlot.callCount, addedRef: prevSlot.addedRef }
              : { collided: true, stepIndex: bgIndex, callCount: calls.length, addedRef });
          } else {
            const name = toolName(calls[off]?.name);
            if (hasTracked && BG_TRACKED_TOOL_NAMES.has(name)) {
              const action = name === "manage_task" ? bgToolString(calls[off]?.args?.Action).toLowerCase() : "";
              pendingPlanners.set(target, {
                planner: slim,
                isBgSlot: BG_PENDING_TOOL_NAMES.has(name),
                toolName: name,
                action,
                stepIndex: bgIndex,
                callCount: calls.length,
                addedRef,
              });
            } else {
              pendingPlanners.set(target, {
                planner: null,
                isBgSlot: false,
                toolName: "",
                action: "",
                stepIndex: bgIndex,
                callCount: calls.length,
                addedRef,
              });
            }
          }
        }
        if (needEmitCur && !addedRef.added) {
          addedRef.added = true;
          pushStep(slim || dummyBgPlanner(bgIndex, calls.length));
        }
        if (pendingPlanners.size > 64) {
          for (const k of pendingPlanners.keys()) if (k <= bgIndex) pendingPlanners.delete(k);
        }
      }
    } else if (step.type === "SYSTEM_MESSAGE" || step.type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE") {
      pushStep(slimBgSystem(step, bgIndex));
    } else if (step.type === "GENERIC") {
      if (slot?.isBgSlot || step[backgroundStart] || backgroundNotice(step.content)) {
        if (slot?.planner && !slot.addedRef.added) {
          slot.addedRef.added = true;
          insertPlanner(slot.planner);
        }
        pushStep(slimBgGeneric(step, bgIndex, slot?.toolName, slot?.action));
      }
    }
  }
  return { bgIndex, steps: outSteps, pendingPlanners, bytes };
}

export function sameBgSteps(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = a.length - 1; i >= 0; i--) if (a[i] !== b[i]) return false;
  return true;
}
