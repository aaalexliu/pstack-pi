/**
 * pstack-pi: review and verify children tag how they know each finding, and the
 * parent sees how many findings rest on memory or carry no tag.
 */

/** Roles whose children must tag each finding's evidence. */
const EVIDENCE_ROLES = new Set(["review", "verify"]);

export function needsEvidenceTags(role: string | undefined): boolean {
  return role !== undefined && EVIDENCE_ROLES.has(role);
}

export const EVIDENCE_INSTRUCTION = [
  "End each finding with exactly one tag line that says how you know it:",
  "Evidence: ran <command or script path>",
  "Evidence: read <file:line>",
  "Evidence: memory",
  "Use `Evidence: memory` for anything you recalled, inferred, or did not check in this run.",
].join("\n");

export interface EvidenceCounts {
  /** Findings tagged `Evidence: ran` or `Evidence: read`. */
  tested: number;
  /** Findings tagged `Evidence: memory`. */
  memory: number;
  /** Findings with no tag, or a tag other than ran, read, or memory. */
  untagged: number;
}

// `Evidence: memory`, also as a list item or quote, or with Markdown bold or italics.
const TAG = /^\s*(?:[-*+>]\s+)?[*_]*evidence[*_]*\s*:\s*[*_]*\s*(\w*)/i;
// A finding starts at column 0 as a heading or item with a priority such as [P1], or a "Finding" heading.
const MARKED_START = /^(?:(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)?[*_]*\[P\d\]|#{1,6}\s+[*_]*finding\b)/i;
// Or as a numbered item at column 0.
const NUMBERED_START = /^\d+[.)]\s/;

/**
 * Count a reply's findings by evidence. A tag line closes the finding above it. A finding is recognized by
 * its start line: a heading or item marked with a priority like `[P1]`, a heading that begins with
 * "Finding", or a top-level numbered item. When a stretch holds marked starts, its numbered items count
 * as detail, not findings. Lines inside fenced code blocks are ignored.
 */
export function countEvidence(text: string): EvidenceCounts {
  const counts: EvidenceCounts = { tested: 0, memory: 0, untagged: 0 };
  let marked = 0;
  let numbered = 0;
  let inFence = false;
  const startsSinceLastTag = () => (marked > 0 ? marked : numbered);
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const tag = TAG.exec(line);
    if (tag) {
      const kind = tag[1].toLowerCase();
      if (kind === "ran" || kind === "read") counts.tested++;
      else if (kind === "memory") counts.memory++;
      else counts.untagged++;
      // Every start above this tag but the last one went untagged.
      counts.untagged += Math.max(0, startsSinceLastTag() - 1);
      marked = 0;
      numbered = 0;
    } else if (MARKED_START.test(line)) marked++;
    else if (NUMBERED_START.test(line)) numbered++;
  }
  counts.untagged += startsSinceLastTag();
  return counts;
}

/** The line the parent sees under the reply, or null when every finding cites a run or a read. */
export function evidenceNotice({ memory, untagged }: EvidenceCounts): string | null {
  if (memory === 0 && untagged === 0) return null;
  const findings = (n: number) => `${n} finding${n === 1 ? "" : "s"}`;
  const rests = memory === 1 ? "rests" : "rest";
  const has = untagged === 1 ? "has" : "have";
  const claim =
    memory > 0 && untagged > 0
      ? `${findings(memory)} ${rests} on memory and ${untagged} ${has} no evidence tag`
      : memory > 0
        ? `${findings(memory)} ${rests} on memory`
        : `${findings(untagged)} ${has} no evidence tag`;
  const them = memory + untagged === 1 ? "it" : "them";
  return `pstack: ${claim}. Test ${them} before acting on ${them}.`;
}

/** The reply as the parent gets it: unchanged, plus the notice line for a review or verify child. */
export function withEvidenceNotice(summary: string, role: string | undefined): string {
  if (!needsEvidenceTags(role)) return summary;
  const notice = evidenceNotice(countEvidence(summary));
  return notice ? `${summary}\n\n${notice}` : summary;
}
