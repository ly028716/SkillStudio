export type ScanTargetStatus = "waiting" | "scanning" | "complete" | "partial" | "failed";

export interface ScanProgressTarget {
  rootId: string;
  rootPath: string;
  status: ScanTargetStatus;
}

export function createScanTargets(roots: ReadonlyArray<{ id: string; path: string }>): ScanProgressTarget[] {
  return roots.map((root) => ({ rootId: root.id, rootPath: root.path, status: "waiting" }));
}

export function markScanTarget(targets: ScanProgressTarget[], rootId: string, status: ScanTargetStatus): ScanProgressTarget[] {
  return targets.map((target) => target.rootId === rootId ? { ...target, status } : target);
}

export function scanProgressLabel(targets: ScanProgressTarget[]): string {
  const completed = targets.filter(({ status }) => status === "complete" || status === "partial" || status === "failed").length;
  return `${completed} / ${targets.length} 个目录`;
}

export function scanTargetStatusLabel(status: ScanTargetStatus): string {
  switch (status) {
    case "waiting": return "等待扫描";
    case "scanning": return "正在扫描";
    case "complete": return "扫描完成";
    case "partial": return "部分完成";
    case "failed": return "扫描失败";
  }
}
