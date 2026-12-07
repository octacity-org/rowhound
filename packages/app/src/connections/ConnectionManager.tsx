import { createSignal, For, Show } from "solid-js"
import { Button, Select, Switch, Text, View } from "@solo/solid"
import type { Driver } from "@rowhound/driver-api"
import { CONNECTION_COLOURS, type ConnectionColour } from "../safeguards.ts"
import {
  connectionFromDatabaseFile,
  openDatabaseFilesDialog,
  testConnection,
  type ConnectionTestResult,
  type TestConnectionInput,
} from "./connection-test.ts"
import {
  buildConnectionFormModel,
  validateConnectionForm,
  type ConnectionFormTab,
} from "./form.ts"
import type { ConnectionStore, SavedConnection } from "./store.ts"

export interface ConnectionManagerProps {
  drivers: readonly Driver[]
  store: ConnectionStore
  connections: readonly SavedConnection[]
  onConnectionsChange: (connections: SavedConnection[]) => void
  onConnect?: (connection: SavedConnection) => void
  openSshTunnel?: TestConnectionInput["openSshTunnel"]
}

export function ConnectionManager(props: ConnectionManagerProps) {
  const [selectedDriverId, setSelectedDriverId] = createSignal(props.drivers[0]?.id ?? "")
  const [activeTab, setActiveTab] = createSignal<ConnectionFormTab>("General")
  const [editingId, setEditingId] = createSignal<string | null>(null)
  const [name, setName] = createSignal("")
  const [config, setConfig] = createSignal<Record<string, string>>({})
  const [secrets, setSecrets] = createSignal<Record<string, string>>({})
  const [sshEnabled, setSshEnabled] = createSignal(false)
  const [sshHost, setSshHost] = createSignal("")
  const [sshPort, setSshPort] = createSignal("22")
  const [sshUsername, setSshUsername] = createSignal("")
  const [colour, setColour] = createSignal<ConnectionColour | undefined>(undefined)
  const [label, setLabel] = createSignal("")
  const [readOnly, setReadOnly] = createSignal(false)
  const [confirmWrites, setConfirmWrites] = createSignal(false)
  const [testResult, setTestResult] = createSignal<ConnectionTestResult | null>(null)
  const [errors, setErrors] = createSignal<string[]>([])

  const currentDriver = () =>
    props.drivers.find((d) => d.id === selectedDriverId()) ?? props.drivers[0]

  const formModel = () => {
    const driver = currentDriver()
    return driver ? buildConnectionFormModel(driver) : null
  }

  async function handleOpenDatabaseFiles() {
    try {
      const drafts = await openDatabaseFilesDialog()
      if (drafts.length === 0) return
      for (const draft of drafts) {
        await props.store.saveConnection(draft)
      }
      props.onConnectionsChange(await props.store.load())
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  async function handleFileDrop(paths: string[]) {
    try {
      let added = false
      for (const filePath of paths) {
        const draft = connectionFromDatabaseFile(filePath)
        if (draft) {
          await props.store.saveConnection(draft)
          added = true
        }
      }
      if (added) {
        props.onConnectionsChange(await props.store.load())
      }
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  async function handleTest() {
    const driver = currentDriver()
    if (!driver) return
    setTestResult(null)
    const result = await testConnection({
      driver,
      config: config(),
      secrets: secrets(),
      ssh:
        driver.network && sshEnabled()
          ? {
              enabled: true,
              host: sshHost(),
              port: Number(sshPort()) || 22,
              username: sshUsername() || undefined,
            }
          : undefined,
      openSshTunnel: props.openSshTunnel,
    })
    setTestResult(result)
  }

  async function handleSave() {
    const driver = currentDriver()
    if (!driver) return
    const validationErrors = validateConnectionForm(driver, {
      name: name(),
      config: config(),
      sshEnabled: sshEnabled(),
      sshHost: sshHost(),
    })
    setErrors(validationErrors)
    if (validationErrors.length > 0) return

    const saved: SavedConnection = {
      id: editingId() ?? crypto.randomUUID(),
      name: name().trim(),
      driverId: driver.id,
      config: config(),
      ...(driver.network && sshEnabled()
        ? {
            ssh: {
              enabled: true,
              host: sshHost().trim(),
              port: Number(sshPort()) || 22,
              username: sshUsername().trim() || undefined,
            },
          }
        : {}),
      ...(colour() ? { colour: colour() } : {}),
      ...(label().trim() ? { label: label().trim() } : {}),
      readOnly: readOnly(),
      confirmWrites: confirmWrites(),
    }

    try {
      await props.store.saveConnection(saved, secrets(), driver.secretFields ?? [])
      props.onConnectionsChange(await props.store.load())
      setEditingId(saved.id)
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  return (
    <View
      testId="connection-manager"
      {...({
        onFileDrop: (event: { paths?: string[] }) => {
          if (Array.isArray(event.paths)) {
            void handleFileDrop(event.paths)
          }
        },
      } as Record<string, unknown>)}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "bold" }}>Connections</Text>
        <Button
          testId="open-db-file-button"
          onClick={() => void handleOpenDatabaseFiles()}
          style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}
        >
          <Text style={{ fontSize: 11 }}>Open file…</Text>
        </Button>
      </View>

      <For each={props.connections}>
        {(conn) => (
          <View
            testId={`connection-item-${conn.id}`}
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              padding: 6,
              borderRadius: 4,
            }}
          >
            <Button
              onClick={() => props.onConnect?.(conn)}
              style={{
                display: "flex",
                flexDirection: "row",
                gap: 6,
                backgroundColor: "transparent",
                padding: 0,
              }}
            >
              <Text style={{ fontSize: 12 }}>
                {conn.label ? `[${conn.label}] ` : ""}
                {conn.name}
                {conn.readOnly ? " (RO)" : ""}
              </Text>
            </Button>
            <Button
              testId={`delete-connection-${conn.id}`}
              onClick={() => {
                const drv = props.drivers.find((d) => d.id === conn.driverId)
                void props.store
                  .deleteConnection(conn.id, drv?.secretFields ?? [])
                  .then(() => props.store.load())
                  .then(props.onConnectionsChange)
                  .catch((error) => {
                    setErrors([error instanceof Error ? error.message : String(error)])
                  })
              }}
              style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            >
              <Text style={{ fontSize: 10 }}>Delete</Text>
            </Button>
          </View>
        )}
      </For>

      <Show when={formModel()}>
        <View
          testId="connection-form"
          style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 6 }}
        >
          <Select
            testId="driver-select"
            options={props.drivers.map((d) => ({ value: d.id, label: d.displayName }))}
            value={selectedDriverId()}
            onChange={(id) => {
              setSelectedDriverId(id)
              setActiveTab("General")
              setTestResult(null)
            }}
          />

          <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
            <For each={formModel()?.tabs ?? []}>
              {(tab) => (
                <Button
                  testId={`form-tab-${tab}`}
                  onClick={() => setActiveTab(tab)}
                  style={{
                    paddingLeft: 8,
                    paddingRight: 8,
                    paddingTop: 4,
                    paddingBottom: 4,
                  }}
                >
                  <Text style={{ fontSize: 11 }}>{tab}</Text>
                </Button>
              )}
            </For>
          </View>

          <Show when={activeTab() === "General"}>
            <For each={formModel()?.fields ?? []}>
              {(field) => (
                <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <Text style={{ fontSize: 11 }}>
                    {field.label}
                    {field.required ? " *" : ""}
                  </Text>
                  <Text style={{ fontSize: 11 }}>
                    {field.isSecret
                      ? secrets()[field.name]
                        ? "••••••••"
                        : field.placeholder ?? ""
                      : config()[field.name] ?? field.defaultValue ?? field.placeholder ?? ""}
                  </Text>
                </View>
              )}
            </For>
          </Show>

          <Show when={activeTab() === "SSH" && formModel()?.supportsSsh}>
            <View testId="ssh-tab-panel" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <Switch
                testId="ssh-enabled-switch"
                checked={sshEnabled()}
                onChange={setSshEnabled}
                label="Connect via SSH tunnel"
              />
              <Text style={{ fontSize: 11 }}>SSH Host: {sshHost() || "bastion.example.com"}</Text>
              <Text style={{ fontSize: 11 }}>SSH Port: {sshPort()}</Text>
              <Text style={{ fontSize: 11 }}>SSH User: {sshUsername() || "(default)"}</Text>
            </View>
          </Show>

          <Show when={activeTab() === "Options"}>
            <View
              testId="options-tab-panel"
              style={{ display: "flex", flexDirection: "column", gap: 6 }}
            >
              <Select
                testId="colour-select"
                options={CONNECTION_COLOURS.map((c) => ({ value: c, label: c }))}
                value={colour()}
                onChange={(c) => setColour(c)}
                placeholder="Connection colour"
              />
              <Text style={{ fontSize: 11 }}>Label: {label() || "(none)"}</Text>
              <Switch
                testId="readonly-switch"
                checked={readOnly()}
                onChange={setReadOnly}
                label="Read-only connection"
              />
              <Switch
                testId="confirm-writes-switch"
                checked={confirmWrites()}
                onChange={setConfirmWrites}
                label="Confirm before running writes"
              />
            </View>
          </Show>

          <Show when={errors().length > 0}>
            <Text testId="form-errors" style={{ fontSize: 11, color: "#ef4444" }}>
              {errors().join("; ")}
            </Text>
          </Show>

          <Show when={testResult()}>
            <Text testId="test-connection-result" style={{ fontSize: 11 }}>
              {testResult()?.ok
                ? `Connected (${Math.round(testResult()!.durationMs)} ms)`
                : `Failed at ${(testResult() as { step: string }).step}: ${(testResult() as { message: string }).message}`}
            </Text>
          </Show>

          <View style={{ display: "flex", flexDirection: "row", gap: 6 }}>
            <Button
              testId="test-connection-button"
              onClick={() => void handleTest()}
              style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
            >
              <Text style={{ fontSize: 11 }}>Test</Text>
            </Button>
            <Button
              testId="save-connection-button"
              onClick={() => void handleSave()}
              style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
            >
              <Text style={{ fontSize: 11 }}>Save</Text>
            </Button>
          </View>
        </View>
      </Show>
    </View>
  )
}
