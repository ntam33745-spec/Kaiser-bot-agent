/**
 * @kaiser/verification
 * Strict Verification Runtime: never marks a task completed without concrete evidence.
 * Explicitly classifies tasks as completed, partially_completed, failed, or unverified.
 */

import {
  nowIso,
  type SubTask,
  type TaskRecord,
  type TaskStatus,
  type VerificationEvidence,
} from "../../shared/src/index.ts";

export interface VerificationReport {
  overallStatus: TaskStatus;
  verifiedCount: number;
  partialCount: number;
  failedCount: number;
  unverifiedCount: number;
  evidenceSummary: string;
}

export function verifySubtaskOutput(
  subtask: SubTask,
  outputSummary: string,
  checks: Array<{ check: string; passed: boolean; detail: string }>,
): { status: TaskStatus; evidence: VerificationEvidence[] } {
  const ts = nowIso();
  const evidence: VerificationEvidence[] = checks.map((c) => ({
    ...c,
    verifiedAt: ts,
  }));

  if (!outputSummary.trim()) {
    evidence.push({
      check: "non_empty_output",
      passed: false,
      detail: "Subtask produced empty output",
      verifiedAt: ts,
    });
    return { status: "failed", evidence };
  }

  if (evidence.length === 0) {
    return {
      status: "unverified",
      evidence: [
        {
          check: "explicit_verification_present",
          passed: false,
          detail: "No verification checks were executed",
          verifiedAt: ts,
        },
      ],
    };
  }

  const allPassed = evidence.every((e) => e.passed);
  const somePassed = evidence.some((e) => e.passed);
  if (allPassed) return { status: "completed", evidence };
  if (somePassed) return { status: "partially_completed", evidence };
  return { status: "failed", evidence };
}

export function summarizeTaskVerification(task: TaskRecord): VerificationReport {
  let verifiedCount = 0;
  let partialCount = 0;
  let failedCount = 0;
  let unverifiedCount = 0;

  for (const s of task.subtasks) {
    if (s.status === "completed") verifiedCount += 1;
    else if (s.status === "partially_completed") partialCount += 1;
    else if (s.status === "failed") failedCount += 1;
    else unverifiedCount += 1;
  }

  let overallStatus: TaskStatus;
  if (task.status === "cancelled") {
    overallStatus = "cancelled";
  } else if (task.subtasks.length === 0) {
    overallStatus = "unverified";
  } else if (verifiedCount === task.subtasks.length) {
    overallStatus = "completed";
  } else if (failedCount === task.subtasks.length) {
    overallStatus = "failed";
  } else if (verifiedCount > 0 || partialCount > 0) {
    overallStatus = "partially_completed";
  } else {
    overallStatus = "unverified";
  }

  return {
    overallStatus,
    verifiedCount,
    partialCount,
    failedCount,
    unverifiedCount,
    evidenceSummary: `verified=${verifiedCount}, partial=${partialCount}, failed=${failedCount}, unverified=${unverifiedCount}`,
  };
}
