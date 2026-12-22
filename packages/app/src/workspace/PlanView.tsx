import { For, Show, type Accessor } from "solid-js"
import { Switch, Text, View, type StyleDesc } from "@solo/solid"
import type { QueryPlan, QueryPlanNode } from "../query-plan"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ONE_LINE } from "../ui/controls"

export interface PlanViewProps {
  plan: QueryPlan
  /** Gets the plan again, running the statement when true. Missing where that is not allowed. */
  onAnalyze?: (analyze: boolean) => void
  theme: Accessor<ShellTheme>
}

const NUMBER_WIDTH = 92

const count = (value: number) => Math.round(value).toLocaleString("en-US")
const ms = (value: number) => `${value.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ms`

function withDepth(node: QueryPlanNode, depth = 0): { node: QueryPlanNode; depth: number }[] {
  return [{ node, depth }, ...node.children.flatMap((child) => withDepth(child, depth + 1))]
}

function describeNode({ nodeType, indexName, relationName, alias }: QueryPlanNode): string {
  return [
    nodeType,
    ...(indexName ? [`using ${indexName}`] : []),
    ...(relationName ? [`on ${relationName}`] : []),
    ...(relationName && alias && alias !== relationName ? [alias] : []),
  ].join(" ")
}

function describePlan({ analyzed, planningTimeMs, executionTimeMs }: QueryPlan): string {
  if (!analyzed) return "Estimates only, the query did not run"
  return [
    ...(planningTimeMs === null ? [] : [`Planning ${ms(planningTimeMs)}`]),
    ...(executionTimeMs === null ? [] : [`Execution ${ms(executionTimeMs)}`]),
  ].join(" · ")
}

/** A PostgreSQL query plan as a tree, one row per node. */
export function PlanView(props: PlanViewProps) {
  const theme = () => props.theme()
  const analyzed = () => props.plan.analyzed
  const number = (): StyleDesc => ({
    ...ONE_LINE,
    width: NUMBER_WIDTH,
    flexShrink: 0,
    textAlign: "right",
    fontSize: 12,
    color: theme().text,
  })
  const row: StyleDesc = {
    display: "flex",
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    paddingLeft: 14,
    paddingRight: 14,
  }
  /** Both row counts cover every time the node ran, so that they compare. */
  const loops = (node: QueryPlanNode) => node.actualLoops || 1
  const share = (node: QueryPlanNode) => node.timeShare ?? node.costShare

  return (
    <View
      testId="plan-tree"
      style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}
    >
      <View style={{ ...row, height: 28, borderBottomWidth: 1, borderColor: theme().border }}>
        <Text style={{ flexGrow: 1, width: 0, fontSize: 12, color: theme().textMuted }}>Step</Text>
        <For
          each={[
            "Cost",
            "Est. rows",
            ...(analyzed() ? ["Rows", "Time"] : []),
            analyzed() ? "Own time" : "Own cost",
          ]}
        >
          {(title) => <Text style={{ ...number(), color: theme().textMuted }}>{title}</Text>}
        </For>
      </View>
      <View
        style={{
          display: "flex",
          flexDirection: "column",
          flexGrow: 1,
          height: 0,
          minHeight: 0,
          overflowY: "scroll",
        }}
      >
        <For each={withDepth(props.plan.root)}>
          {({ node, depth }, index) => (
            <View
              testId={`plan-node-${index()}`}
              style={{
                ...row,
                height: 28,
                backgroundColor: node.isSlowest ? theme().selectedBg : "transparent",
              }}
            >
              <Text
                style={{
                  ...ONE_LINE,
                  flexGrow: 1,
                  width: 0,
                  paddingLeft: depth * 18,
                  fontSize: 13,
                  fontWeight: node.isSlowest ? 600 : 400,
                  color: theme().text,
                }}
              >
                {describeNode(node)}
              </Text>
              <Show when={node.isSlowest}>
                <Text
                  testId={`plan-slowest-${index()}`}
                  style={{ flexShrink: 0, fontSize: 11, color: theme().danger }}
                >
                  {analyzed() ? "slowest" : "highest cost"}
                </Text>
              </Show>
              <Text style={number()}>{count(node.totalCost)}</Text>
              <Text style={number()}>{count(node.planRows * loops(node))}</Text>
              <Show when={analyzed()}>
                <Text style={number()}>
                  {node.actualRows === null ? "" : count(node.actualRows * loops(node))}
                </Text>
                <Text style={number()}>
                  {node.actualLoops === 0
                    ? "not run"
                    : node.actualTotalTimeMs === null
                      ? ""
                      : ms(node.actualTotalTimeMs)}
                </Text>
              </Show>
              <Text style={{ ...number(), color: node.isSlowest ? theme().danger : theme().text }}>
                {`${Math.round(share(node) * 100)}%`}
              </Text>
            </View>
          )}
        </For>
      </View>
      <View
        style={{
          ...row,
          height: 34,
          gap: 8,
          borderTopWidth: 1,
          borderColor: theme().border,
        }}
      >
        <Text
          testId="plan-summary"
          style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 12, color: theme().textMuted }}
        >
          {describePlan(props.plan)}
        </Text>
        <Show when={props.onAnalyze}>
          <Switch
            testId="analyze-switch"
            checked={analyzed()}
            onChange={(on) => props.onAnalyze!(on)}
            label="ANALYZE (runs the query)"
            theme={soloTheme(theme())}
          />
        </Show>
      </View>
    </View>
  )
}
