export type C64ReviewStatus = "suggested" | "reviewed" | "confirmed" | "rejected";
export type C64ReviewEvidence = "static" | "dynamic" | "user";

export interface C64AnalysisReview {
    readonly status: C64ReviewStatus;
    readonly evidence: C64ReviewEvidence;
    readonly note: string;
    readonly verifiedSnapshotId?: string;
}

export function defaultC64Review(evidence: C64ReviewEvidence = "user"): C64AnalysisReview {
    return { status: "suggested", evidence, note: "" };
}

export function resolveC64Review(
    review: C64AnalysisReview | undefined,
    evidence: C64ReviewEvidence = "user",
): C64AnalysisReview {
    return review ?? defaultC64Review(evidence);
}
