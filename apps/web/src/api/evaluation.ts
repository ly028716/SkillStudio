import type { ApiEnvelope, EvaluationCaseInput, EvaluationCaseRevision, EvaluationFileDiff, EvaluationHostComparison, EvaluationHumanReview, EvaluationPreflight, EvaluationRunGroup } from "@skillstudio/contracts";
import { resolveConnectorBaseUrl } from "./client.js";

export type EvaluationGroupDetail = EvaluationRunGroup & { comparisons: EvaluationHostComparison[] };

export class EvaluationRequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function createEvaluationClient(fetchImpl: typeof fetch, baseUrl: string) {
  const base = resolveConnectorBaseUrl(baseUrl);
  async function request<T>(endpoint: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", body?: unknown): Promise<T> {
    const response = await fetchImpl(`${base}${endpoint}`, { method, credentials: base ? "include" : "same-origin",
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const payload: unknown = await response.json();
    if (!response.ok) {
      const error = payload as { code?: string; message?: string };
      throw new EvaluationRequestError(error.code ?? "REQUEST_FAILED", error.message ?? "请求失败。");
    }
    return (payload as ApiEnvelope<T>).data;
  }
  return {
    listCases: () => request<EvaluationCaseRevision[]>("/api/evaluation/cases"),
    getCase: (id: string) => request<EvaluationCaseRevision>(`/api/evaluation/cases/${encodeURIComponent(id)}`),
    saveCase: (input: EvaluationCaseInput, id?: string) => request<EvaluationCaseRevision>(id ? `/api/evaluation/cases/${encodeURIComponent(id)}` : "/api/evaluation/cases", id ? "PUT" : "POST", input),
    preflight: (id: string) => request<EvaluationPreflight>(`/api/evaluation/cases/${encodeURIComponent(id)}/preflight`, "POST", {}),
    start: (preparedId: string) => request<EvaluationRunGroup>("/api/evaluation/run-groups", "POST", { preparedId }),
    listGroups: () => request<EvaluationRunGroup[]>("/api/evaluation/run-groups"),
    getGroup: (id: string) => request<EvaluationGroupDetail>(`/api/evaluation/run-groups/${encodeURIComponent(id)}`),
    deleteGroup: (id: string) => request<{ deleted: boolean }>(`/api/evaluation/run-groups/${encodeURIComponent(id)}`, "DELETE"),
    cancel: (id: string) => request<{ canceled: boolean }>(`/api/evaluation/run-groups/${encodeURIComponent(id)}/cancel`, "POST", {}),
    cancelExecution: (groupId: string, executionId: string) => request<{ canceled: boolean }>(`/api/evaluation/run-groups/${encodeURIComponent(groupId)}/executions/${encodeURIComponent(executionId)}/cancel`, "POST", {}),
    review: (groupId: string, review: Omit<EvaluationHumanReview, "updatedAt">) => request<EvaluationRunGroup>("/api/evaluation/reviews", "POST", { groupId, ...review }),
    log: (groupId: string, executionId: string, kind: "stdout" | "stderr") => request<string>(`/api/evaluation/run-groups/${encodeURIComponent(groupId)}/executions/${encodeURIComponent(executionId)}/log?kind=${kind}`),
    diff: (groupId: string, executionId: string) => request<EvaluationFileDiff[]>(`/api/evaluation/run-groups/${encodeURIComponent(groupId)}/executions/${encodeURIComponent(executionId)}/diff`),
  };
}
