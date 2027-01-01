import { For, Match, Show, Switch, type Accessor } from "solid-js"
import {
  Button,
  Switch as Toggle,
  Text,
  View,
  writeClipboardText,
  type StyleDesc,
} from "@solo/solid"
import { SqlEditor } from "../editor/SqlEditor"
import { ResultGrid } from "../results/ResultGrid"
import { SchemaBrowser } from "../schema/SchemaBrowser"
import { formatShortcut } from "../shell/commands"
import { connectionHex, MONO_FONT, soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, IconButton, LabelChip, Notice, ONE_LINE, SectionHeading } from "../ui/controls"
import { onRightClick, type MenuAction } from "../ui/context-menu"
import { Icon } from "../ui/Icon"
import type { ExportFormat } from "@rowhound/driver-api"
import type { OpenConnection } from "../connections/open-connection"
import { PlanView } from "./PlanView"
import {
  canExplain,
  fileNameFromPath,
  type QueryTab,
  type StatementOutcome,
  type StatementResult,
  type Workspace,
} from "./workspace"

interface PaneProps {
  workspace: Workspace
  theme: Accessor<ShellTheme>
}

/**
 * Fills its pane, or takes no space. Solo has no `display: "none"`; a mounted
 * but empty box keeps an inactive tab's undo history and scroll position.
 */
function paneStyle(shown: boolean): StyleDesc {
  return {
    display: "flex",
    flexDirection: "column",
    flexGrow: shown ? 1 : 0,
    height: 0,
    minHeight: 0,
    overflow: "hidden",
  }
}

/** The tab's shown name: its file name once saved, with a dot when edited. */
function tabLabel(tab: QueryTab): string {
  const { filePath, dirty } = tab.view()
  const name = filePath ? fileNameFromPath(filePath) : tab.title
  return `${name}${dirty ? " •" : ""} · ${tab.connection.saved.name}`
}

/** What a tab shows about its session beyond being ready. */
function tabState(tab: QueryTab): string | null {
  const { running, session } = tab.view()
  if (session.state === "disconnected") return "disconnected"
  if (session.state === "connecting") return "connecting"
  if (session.transactionState === "failed") return "transaction failed"
  if (session.transactionState === "open") return "transaction open"
  return running ? "running" : null
}

/** The active connection, and the actions on its query. Doubles as the window's title bar. */
export function WorkspaceHeader(props: PaneProps) {
  const { workspace, theme } = props
  const view = () => workspace.activeTab()?.view()
  const saved = () => workspace.activeTab()?.connection.saved
  return (
    <View
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexGrow: 1,
        width: 0,
        height: "100%",
        gap: 6,
      }}
    >
      <View
        windowDragRegion
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          flexGrow: 1,
          width: 0,
          minWidth: 0,
          height: "100%",
          gap: 9,
        }}
      >
        <Show when={saved()?.label}>
          <LabelChip
            theme={theme}
            label={saved()!.label!}
            colour={connectionHex(saved()!.colour)}
          />
        </Show>
        <Text
          testId="header-connection"
          style={{ ...ONE_LINE, fontSize: 14, fontWeight: 600, color: theme().text }}
        >
          {saved()?.name ?? ""}
        </Text>
        <Show when={saved()?.readOnly}>
          <Icon name="lock" colour={theme().textMuted} size={13} />
        </Show>
      </View>
      <Show when={view() && !workspace.covered()}>
        <Show
          when={!view()!.running}
          fallback={
            <ActionButton
              theme={theme}
              testId="cancel-button"
              icon="stop"
              label="Cancel"
              hint={formatShortcut("cmd-.")}
              onClick={() => void workspace.cancel()}
            />
          }
        >
          <Show when={canExplain(workspace.activeTab()!.connection)}>
            <ActionButton
              theme={theme}
              testId="explain-button"
              icon="plan"
              label="Explain"
              onClick={() => void workspace.explain()}
            />
          </Show>
          <ActionButton
            theme={theme}
            testId="run-all-button"
            label="Run all"
            hint={formatShortcut("cmd-shift-enter")}
            onClick={() => void workspace.runAll()}
          />
          <ActionButton
            theme={theme}
            testId="run-button"
            kind="primary"
            icon="play"
            label="Run"
            hint={formatShortcut("cmd-enter")}
            onClick={() => void workspace.runStatement()}
          />
        </Show>
      </Show>
    </View>
  )
}

/** The active tab's commit mode, and what ends its open transaction. */
function TransactionControls({ workspace, theme }: PaneProps) {
  const view = () => workspace.activeTab()?.view()
  const transaction = () => view()?.session.transactionState ?? "idle"
  return (
    <Show when={view()}>
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          height: 34,
          paddingLeft: 13,
          gap: 6,
        }}
      >
        <Toggle
          testId="auto-commit-switch"
          checked={view()!.session.commitMode === "auto"}
          onChange={workspace.setAutoCommit}
          label="Auto-commit"
          theme={soloTheme(theme())}
        />
        <Show when={transaction() !== "idle"}>
          <ActionButton
            theme={theme}
            testId="rollback-button"
            icon="undo"
            label="Roll back"
            disabled={view()!.running}
            onClick={() => void workspace.rollback()}
          />
          <Show when={transaction() === "open"}>
            <ActionButton
              theme={theme}
              testId="commit-button"
              icon="check"
              label="Commit"
              disabled={view()!.running}
              onClick={() => void workspace.commit()}
            />
          </Show>
        </Show>
      </View>
    </Show>
  )
}

function queryMenu(workspace: Workspace, tab: QueryTab): MenuAction[][] {
  const { running } = tab.view()
  return [
    [
      { id: "query.run", label: "Run", disabled: running, run: () => void workspace.runStatement() },
      { id: "query.runAll", label: "Run all", disabled: running, run: () => void workspace.runAll() },
      ...(canExplain(tab.connection)
        ? [
            {
              id: "query.explain",
              label: "Explain",
              disabled: running,
              run: () => void workspace.explain(),
            },
          ]
        : []),
    ],
  ]
}

function tabMenu(workspace: Workspace, tab: QueryTab): MenuAction[][] {
  const { filePath, session } = tab.view()
  /** The workspace saves and adds tabs for the active tab. */
  const onTab = (run: () => unknown) => () => {
    workspace.activate(tab)
    void run()
  }
  return [
    [
      { id: "tab.new", label: "New query tab", run: onTab(() => workspace.newTab()) },
      ...(session.state === "disconnected"
        ? [{ id: "tab.reconnect", label: "Reconnect", run: () => void workspace.reconnect(tab) }]
        : []),
    ],
    [
      { id: "tab.save", label: "Save", run: onTab(() => workspace.saveQuery()) },
      { id: "tab.saveAs", label: "Save as…", run: onTab(() => workspace.saveQuery({ saveAs: true })) },
      ...(filePath
        ? [{ id: "tab.copyPath", label: "Copy file path", run: () => writeClipboardText(filePath) }]
        : []),
    ],
    [
      { id: "tab.close", label: "Close tab", run: () => void workspace.closeTab(tab) },
      {
        id: "tab.closeOthers",
        label: "Close other tabs",
        disabled: workspace.tabs().length < 2,
        run: () => void workspace.closeOtherTabs(tab),
      },
    ],
  ]
}

export function EditorPane(props: PaneProps) {
  const { workspace, theme } = props
  const isActive = (tab: QueryTab) => workspace.activeTab() === tab
  return (
    <Show when={workspace.tabs().length > 0}>
      <View
        testId="query-tabs"
        style={{
          display: "flex",
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          flexShrink: 0,
          paddingRight: 8,
          backgroundColor: theme().sidebarBg,
          borderBottomWidth: 1,
          borderColor: theme().border,
        }}
      >
        <For each={workspace.tabs()}>
          {(tab) => (
            <View
              testId={`tab-${tab.id}`}
              onMouseDown={onRightClick(() => tabMenu(workspace, tab))}
              style={{
                display: "flex",
                flexDirection: "row",
                alignItems: "center",
                height: 34,
                paddingRight: 5,
                borderRightWidth: 1,
                borderColor: theme().border,
                backgroundColor: isActive(tab) ? theme().bg : "transparent",
                hover: { backgroundColor: isActive(tab) ? theme().bg : theme().hoverBg },
              }}
            >
              <Button
                testId={`query-tab-${tab.id}`}
                tabIndex={0}
                onClick={() => workspace.activate(tab)}
                style={{
                  height: 34,
                  gap: 8,
                  paddingLeft: 13,
                  paddingRight: 6,
                  paddingTop: 0,
                  paddingBottom: 0,
                  borderRadius: 0,
                  borderWidth: 1,
                  borderColor: "transparent",
                  backgroundColor: "transparent",
                  focusVisible: { borderColor: theme().accentText },
                }}
              >
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor:
                      connectionHex(tab.connection.saved.colour) ?? theme().textFaint,
                  }}
                />
                <Text
                  style={{
                    fontSize: 12,
                    whiteSpace: "nowrap",
                    color: isActive(tab) ? theme().text : theme().textMuted,
                  }}
                >
                  {tabLabel(tab)}
                </Text>
                <Show when={tabState(tab)}>
                  <Text
                    testId={`tab-state-${tab.id}`}
                    style={{
                      fontSize: 11,
                      whiteSpace: "nowrap",
                      color: /failed|disconnected/.test(tabState(tab)!)
                        ? theme().danger
                        : theme().accentText,
                    }}
                  >
                    {tabState(tab)}
                  </Text>
                </Show>
              </Button>
              <IconButton
                theme={theme}
                testId={`close-tab-${tab.id}`}
                icon="close"
                label="Close tab"
                size={20}
                onClick={() => void workspace.closeTab(tab)}
              />
            </View>
          )}
        </For>
        <View style={{ paddingLeft: 5, flexGrow: 1 }}>
          <IconButton
            theme={theme}
            testId="new-query-tab"
            icon="plus"
            label="New query tab"
            onClick={() => void workspace.newTab()}
          />
        </View>
        <TransactionControls {...props} />
      </View>
      <For each={workspace.tabs()}>
        {(tab) => (
          <View style={paneStyle(isActive(tab))}>
            <SqlEditor tab={tab} menuActions={() => queryMenu(workspace, tab)} theme={theme} />
          </View>
        )}
      </For>
    </Show>
  )
}

function firstLine(sql: string): string {
  const line = sql.trim().split("\n", 1)[0]!
  return line.length > 24 ? `${line.slice(0, 24)}…` : line
}

function Outcome(props: {
  result: StatementResult
  onExport: (format: ExportFormat) => void
  /** Missing on a read-only connection. */
  onAnalyze?: (analyze: boolean) => void
  theme: Accessor<ShellTheme>
}) {
  const as = <K extends StatementOutcome["kind"]>(kind: K) => {
    const outcome = props.result.outcome()
    return outcome.kind === kind ? (outcome as Extract<StatementOutcome, { kind: K }>) : undefined
  }
  return (
    <Switch>
      <Match when={as("running")}>
        <Text
          testId="result-running"
          style={{ fontSize: 13, padding: 14, color: props.theme().textMuted }}
        >
          Running…
        </Text>
      </Match>
      <Match when={as("error")}>
        <View
          onMouseDown={onRightClick(() => [
            [
              {
                id: "error.copy",
                label: "Copy message",
                run: () => writeClipboardText(as("error")?.message ?? ""),
              },
            ],
          ])}
          style={{ padding: 14 }}
        >
          <Notice theme={props.theme} testId="result-error" text={as("error")?.message ?? ""} />
        </View>
      </Match>
      <Match when={as("command")}>
        <Text
          testId="result-command"
          style={{ fontSize: 13, padding: 14, color: props.theme().success }}
        >
          {`Done${
            as("command")?.rowsAffected == null ? "" : `, ${as("command")?.rowsAffected} rows affected`
          } · ${Math.round(as("command")?.durationMs ?? 0)} ms`}
        </Text>
      </Match>
      <Match when={as("plan")}>
        <PlanView plan={as("plan")!.plan} onAnalyze={props.onAnalyze} theme={props.theme} />
      </Match>
      <Match when={as("rows")}>
        <ResultGrid
          rows={as("rows")!.rows}
          durationMs={as("rows")!.durationMs}
          onExport={props.onExport}
          theme={props.theme}
        />
      </Match>
    </Switch>
  )
}

export function ResultsPane(props: PaneProps) {
  const { workspace } = props
  return (
    <For each={workspace.tabs()}>
      {(tab) => (
        <View style={paneStyle(workspace.activeTab() === tab)}>
          <Show when={tab.view().results.length === 0}>
            <Text
              testId="results-empty"
              style={{ fontSize: 13, padding: 14, color: props.theme().textMuted }}
            >
              {`Results appear here. ${formatShortcut("cmd-enter")} runs the statement at the caret.`}
            </Text>
          </Show>
          <Show when={tab.view().results.length > 1}>
            <View
              style={{
                display: "flex",
                flexDirection: "row",
                flexWrap: "wrap",
                flexShrink: 0,
                gap: 4,
                paddingLeft: 10,
                paddingRight: 10,
                paddingTop: 4,
                paddingBottom: 6,
              }}
            >
              <For each={tab.view().results}>
                {(result, index) => (
                  <Button
                    testId={`result-tab-${index() + 1}`}
                    onClick={() => workspace.showResult(tab, result)}
                    onMouseDown={onRightClick(() => [
                      [
                        {
                          id: "result.copySql",
                          label: "Copy SQL",
                          run: () => writeClipboardText(result.sql),
                        },
                      ],
                    ])}
                    tabIndex={0}
                    style={{
                      height: 24,
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 0,
                      paddingBottom: 0,
                      borderRadius: 5,
                      borderWidth: 1,
                      borderColor: "transparent",
                      backgroundColor:
                        tab.view().activeResult === result
                          ? props.theme().selectedBg
                          : "transparent",
                      hover: { backgroundColor: props.theme().hoverBg },
                      focusVisible: { borderColor: props.theme().accentText },
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: MONO_FONT,
                        color:
                          result.outcome().kind === "error"
                            ? props.theme().danger
                            : props.theme().text,
                      }}
                    >
                      {`${index() + 1}: ${firstLine(result.sql)}`}
                    </Text>
                  </Button>
                )}
              </For>
            </View>
          </Show>
          <For each={tab.view().results}>
            {(result) => (
              <View style={paneStyle(tab.view().activeResult === result)}>
                <Outcome
                  result={result}
                  onExport={(format) => void workspace.exportResult(tab, result, format)}
                  onAnalyze={
                    tab.connection.saved.readOnly
                      ? undefined
                      : (analyze) => void workspace.analyzePlan(tab, analyze)
                  }
                  theme={props.theme}
                />
              </View>
            )}
          </For>
        </View>
      )}
    </For>
  )
}

export function SchemaPane(props: PaneProps) {
  const connections = (): OpenConnection[] => {
    const tab = props.workspace.activeTab()
    return tab ? [tab.connection] : []
  }
  return (
    <>
      <For
        each={connections()}
        fallback={
          <>
            <SectionHeading theme={props.theme} title="Schema" />
            <Text style={{ fontSize: 12, paddingLeft: 8, color: props.theme().textMuted }}>
              Connect to a database to browse it
            </Text>
          </>
        }
      >
        {(connection) => (
          <SchemaBrowser
            controller={connection.schema}
            quoteIdentifier={connection.driver.dialect.quoteIdentifier}
            onSelectTop100={(sql) => void props.workspace.openQuery(sql)}
            onBackUp={(scope) => props.workspace.openBackup(scope)}
            onDiagram={(schema) => void props.workspace.openDiagram(schema)}
            onGenerate={
              connection.saved.readOnly
                ? undefined
                : (scope) => void props.workspace.openGenerate(scope)
            }
            theme={props.theme}
          />
        )}
      </For>
    </>
  )
}

/** The active tab's connection and transaction, then the latest notice. */
export function StatusLine(props: PaneProps) {
  const { workspace } = props
  const session = () => workspace.activeTab()?.view().session

  const text = () => {
    const tab = workspace.activeTab()
    const parts: string[] = []
    if (tab) {
      const { saved } = tab.connection
      parts.push(`${saved.label ? `[${saved.label}] ` : ""}${saved.name}`)
      if (saved.readOnly) parts.push("read-only")
      const { exportedRows, running } = tab.view()
      const { state, commitMode, transactionState, transactionLost, lastError } = tab.view().session
      if (commitMode === "manual") parts.push("manual commit")
      if (state === "disconnected") {
        parts.push(`Disconnected: ${lastError?.message ?? "connection lost"}`)
        if (transactionLost) parts.push("its open transaction was lost")
      } else if (state === "connecting") {
        parts.push("Reconnecting…")
      } else if (exportedRows !== null) {
        parts.push(`Exporting, ${exportedRows.toLocaleString("en-US")} rows written`)
      } else if (running) {
        parts.push("Running…")
      }
      if (transactionState === "open") parts.push("transaction open")
      if (transactionState === "failed") parts.push("transaction failed, roll it back")
    }
    const notice = workspace.notice()
    if (notice) parts.push(notice)
    return parts.join(" · ") || "Ready"
  }

  return (
    <View
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        flexGrow: 1,
        width: 0,
        minWidth: 0,
      }}
    >
      <Text
        testId="status-text"
        style={{
          ...ONE_LINE,
          fontSize: 11,
          color:
            session()?.state === "disconnected" || session()?.transactionState === "failed"
              ? props.theme().danger
              : props.theme().textMuted,
        }}
      >
        {text()}
      </Text>
      <Show when={session()?.state === "disconnected"}>
        <Button
          testId="reconnect-button"
          onClick={() => void workspace.reconnect(workspace.activeTab()!)}
          tabIndex={0}
          style={{
            height: 20,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 0,
            paddingBottom: 0,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: "transparent",
            backgroundColor: props.theme().accent,
            hover: { backgroundColor: props.theme().accentHover },
            focusVisible: { borderColor: props.theme().text },
          }}
        >
          <Text style={{ fontSize: 11, fontWeight: 600, color: props.theme().onAccent }}>
            Reconnect
          </Text>
        </Button>
      </Show>
    </View>
  )
}
