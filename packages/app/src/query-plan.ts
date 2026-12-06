export interface QueryPlanNode {
  nodeType: string
  relationName?: string
  alias?: string
  indexName?: string
  startupCost: number
  totalCost: number
  selfCost: number
  planRows: number
  actualRows: number | null
  actualLoops: number | null
  actualTotalTimeMs: number | null
  selfTimeMs: number | null
  costShare: number
  timeShare: number | null
  isSlowest: boolean
  children: QueryPlanNode[]
}

export interface QueryPlan {
  root: QueryPlanNode
  analyzed: boolean
  planningTimeMs: number | null
  executionTimeMs: number | null
}

interface RawPgPlanNode {
  "Node Type"?: unknown
  "Relation Name"?: unknown
  Alias?: unknown
  "Index Name"?: unknown
  "Startup Cost"?: unknown
  "Total Cost"?: unknown
  "Plan Rows"?: unknown
  "Actual Rows"?: unknown
  "Actual Loops"?: unknown
  "Actual Total Time"?: unknown
  "Workers Launched"?: unknown
  "Parallel Aware"?: unknown
  Plans?: unknown
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function buildNode(raw: RawPgPlanNode, parallelParticipants = 1): QueryPlanNode {
  const nodeType = typeof raw["Node Type"] === "string" ? raw["Node Type"] : "Unknown"
  const workersLaunched = asNumber(raw["Workers Launched"]) ?? 0
  const childParticipants =
    (nodeType === "Gather" || nodeType === "Gather Merge") && workersLaunched > 0
      ? workersLaunched + 1
      : parallelParticipants

  const rawChildren = Array.isArray(raw.Plans) ? (raw.Plans as RawPgPlanNode[]) : []
  const children = rawChildren.map((child) => buildNode(child, childParticipants))

  const startupCost = asNumber(raw["Startup Cost"]) ?? 0
  const totalCost = asNumber(raw["Total Cost"]) ?? 0
  const childrenTotalCost = children.reduce((sum, c) => sum + c.totalCost, 0)
  const selfCost = Math.max(0, totalCost - childrenTotalCost)

  const planRows = asNumber(raw["Plan Rows"]) ?? 0
  const actualRows = asNumber(raw["Actual Rows"])
  const actualLoops = asNumber(raw["Actual Loops"])
  const perLoopTotalTime = asNumber(raw["Actual Total Time"])
  // Under Gather / Gather Merge, Actual Loops counts parallel participants and Actual Total Time
  // is the per-worker average; divide by parallelParticipants to keep wall-clock time comparable.
  const effectiveLoops =
    actualLoops !== null ? actualLoops / Math.max(1, parallelParticipants) : 1
  const actualTotalTimeMs =
    perLoopTotalTime !== null ? perLoopTotalTime * effectiveLoops : null

  let selfTimeMs: number | null = null
  if (actualTotalTimeMs !== null) {
    const childrenTime = children.reduce((sum, c) => sum + (c.actualTotalTimeMs ?? 0), 0)
    selfTimeMs = Math.max(0, actualTotalTimeMs - childrenTime)
  }

  return {
    nodeType,
    ...(typeof raw["Relation Name"] === "string" ? { relationName: raw["Relation Name"] } : {}),
    ...(typeof raw.Alias === "string" ? { alias: raw.Alias } : {}),
    ...(typeof raw["Index Name"] === "string" ? { indexName: raw["Index Name"] } : {}),
    startupCost,
    totalCost,
    selfCost,
    planRows,
    actualRows,
    actualLoops,
    actualTotalTimeMs,
    selfTimeMs,
    costShare: 0,
    timeShare: null,
    isSlowest: false,
    children,
  }
}

function flattenNodes(node: QueryPlanNode, out: QueryPlanNode[] = []): QueryPlanNode[] {
  out.push(node)
  for (const child of node.children) {
    flattenNodes(child, out)
  }
  return out
}

export function parsePostgresQueryPlan(rawPlan: unknown): QueryPlan {
  const entry = Array.isArray(rawPlan) ? rawPlan[0] : rawPlan
  if (typeof entry !== "object" || entry === null || !("Plan" in entry)) {
    throw new Error("Invalid PostgreSQL EXPLAIN (FORMAT JSON) payload")
  }

  const envelope = entry as {
    Plan: RawPgPlanNode
    "Planning Time"?: unknown
    "Execution Time"?: unknown
  }

  const root = buildNode(envelope.Plan)
  const nodes = flattenNodes(root)
  const analyzed = nodes.some((n) => n.selfTimeMs !== null)

  const totalCostSum = Math.max(
    0,
    nodes.reduce((sum, n) => sum + n.selfCost, 0),
  )
  const totalTimeSum = analyzed
    ? Math.max(
        0,
        nodes.reduce((sum, n) => sum + (n.selfTimeMs ?? 0), 0),
      )
    : 0

  let maxMetric = -1
  for (const node of nodes) {
    node.costShare = totalCostSum > 0 ? node.selfCost / totalCostSum : 0
    if (analyzed) {
      node.timeShare = totalTimeSum > 0 ? (node.selfTimeMs ?? 0) / totalTimeSum : 0
      const metric = node.selfTimeMs ?? 0
      if (metric > maxMetric) maxMetric = metric
    } else {
      if (node.selfCost > maxMetric) maxMetric = node.selfCost
    }
  }

  if (maxMetric > 0) {
    for (const node of nodes) {
      const metric = analyzed ? (node.selfTimeMs ?? 0) : node.selfCost
      node.isSlowest = Math.abs(metric - maxMetric) < 1e-9
    }
  }

  return {
    root,
    analyzed,
    planningTimeMs: asNumber(envelope["Planning Time"]),
    executionTimeMs: asNumber(envelope["Execution Time"]),
  }
}
