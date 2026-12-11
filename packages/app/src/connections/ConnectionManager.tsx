import { createSignal, For, Show } from "solid-js"
import { Button, Select, selectFiles, Switch, Text, View } from "@solo/solid"
import type { Driver, SshTunnelFactory, WorkerLike } from "@rowhound/driver-api"
import { CONNECTION_COLOURS, type ConnectionColour } from "../safeguards"
import {
  connectionFromDatabaseFile,
  openDatabaseFilesDialog,
  testConnection,
  type ConnectionTestResult,
} from "./connection-test"
import {
  buildConnectionFormModel,
  validateConnectionForm,
  type ConnectionFormTab,
} from "./form"
import {
  SSH_SECRET_FIELDS,
  type ConnectionStore,
  type SavedConnection,
} from "./store"

export interface ConnectionManagerProps {
  drivers: readonly Driver[]
  store: ConnectionStore
  connections: readonly SavedConnection[]
  onConnectionsChange: (connections: SavedConnection[]) => void
  onConnect?: (connection: SavedConnection) => void
  /** Factory creating a Worker for the given driver id (used by Test through DriverConnection). */
  createWorkerForDriver?: (driverId: string) => WorkerLike | undefined
  /** Optional override for SSH tunnel creation (defaults to `createSystemSshTunnel`). */
  createSshTunnel?: SshTunnelFactory
}

const INPUT_STYLE = {
  height: 26,
  paddingLeft: 6,
  paddingRight: 6,
  borderWidth: 1,
  borderRadius: 4,
  fontSize: 12,
}

export function ConnectionManager(props: ConnectionManagerProps) {
  const defaultDriver = props.drivers[0]
  const [selectedDriverId, setSelectedDriverId] = createSignal(defaultDriver?.id ?? "")
  const [activeTab, setActiveTab] = createSignal<ConnectionFormTab>("General")
  const [editingId, setEditingId] = createSignal<string | null>(null)
  const [name, setName] = createSignal("")
  const [config, setConfig] = createSignal<Record<string, string>>(
    defaultDriver ? buildConnectionFormModel(defaultDriver).initialConfig : {},
  )
  const [secrets, setSecrets] = createSignal<Record<string, string>>({})
  /** Names of secret fields currently stored in the vault for the edited connection (values are never prefilled). */
  const [storedSecretFields, setStoredSecretFields] = createSignal<ReadonlySet<string>>(new Set())
  const [sshEnabled, setSshEnabled] = createSignal(false)
  const [sshHost, setSshHost] = createSignal("")
  const [sshPort, setSshPort] = createSignal("22")
  const [sshUser, setSshUser] = createSignal("")
  const [sshIdentityFile, setSshIdentityFile] = createSignal("")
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

  function resetFormForDriver(driverId: string) {
    const drv = props.drivers.find((d) => d.id === driverId) ?? props.drivers[0]
    setEditingId(null)
    setSelectedDriverId(drv?.id ?? "")
    setName("")
    setConfig(drv ? buildConnectionFormModel(drv).initialConfig : {})
    setSecrets({})
    setStoredSecretFields(new Set())
    setSshEnabled(false)
    setSshHost("")
    setSshPort("22")
    setSshUser("")
    setSshIdentityFile("")
    setColour(undefined)
    setLabel("")
    setReadOnly(false)
    setConfirmWrites(false)
    setActiveTab("General")
    setTestResult(null)
    setErrors([])
  }

  async function handleEditConnection(conn: SavedConnection) {
    const drv = props.drivers.find((d) => d.id === conn.driverId)
    setEditingId(conn.id)
    setSelectedDriverId(conn.driverId)
    setName(conn.name)
    setConfig(drv ? buildConnectionFormModel(drv, conn).initialConfig : { ...conn.config })
    setSshEnabled(Boolean(conn.ssh?.enabled))
    setSshHost(conn.ssh?.host ?? "")
    setSshPort(conn.ssh?.port ? String(conn.ssh.port) : "22")
    setSshUser(conn.ssh?.user ?? "")
    setSshIdentityFile(conn.ssh?.identityFile ?? "")
    setColour(conn.colour ?? undefined)
    setLabel(conn.label ?? "")
    setReadOnly(conn.readOnly)
    setConfirmWrites(conn.confirmWrites)
    setActiveTab("General")
    setTestResult(null)
    setErrors([])
    // Never prefill stored secrets into plain-text <input> fields; only track which fields have a stored value.
    setSecrets({})
    setStoredSecretFields(new Set())

    try {
      const secretFields = [...(drv?.secretFields ?? []), ...SSH_SECRET_FIELDS]
      const loaded = await props.store.loadSecrets(conn.id, secretFields)
      setStoredSecretFields(new Set(Object.keys(loaded)))
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  function clearSecretField(fieldName: string) {
    setSecrets((prev) => ({ ...prev, [fieldName]: "" }))
    setStoredSecretFields((prev) => {
      const next = new Set(prev)
      next.delete(fieldName)
      return next
    })
  }

  function mergeSecretsForTest(
    stored: Record<string, string>,
    edited: Record<string, string>,
  ): Record<string, string> {
    const merged: Record<string, string> = { ...stored }
    for (const [k, v] of Object.entries(edited)) {
      if (v === "") delete merged[k]
      else merged[k] = v
    }
    return merged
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

  async function handleBrowseFieldFile(fieldName: string) {
    try {
      const picked = await selectFiles({ multiple: false, prompt: "Select File" })
      if (picked && picked[0]) {
        setConfig((prev) => ({ ...prev, [fieldName]: picked[0]! }))
      }
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  function currentSshConfig(driver: Driver) {
    if (!driver.network || !sshEnabled()) return undefined
    const parsedPort = Number(sshPort())
    return {
      enabled: true,
      host: sshHost().trim(),
      ...(Number.isFinite(parsedPort) && parsedPort > 0 ? { port: Math.floor(parsedPort) } : {}),
      ...(sshUser().trim() ? { user: sshUser().trim() } : {}),
      ...(sshIdentityFile().trim() ? { identityFile: sshIdentityFile().trim() } : {}),
    }
  }

  async function handleTest() {
    const driver = currentDriver()
    if (!driver) return
    setTestResult(null)
    let effectiveSecrets = secrets()
    const currentId = editingId()
    if (currentId) {
      try {
        const secretFields = [...(driver.secretFields ?? []), ...SSH_SECRET_FIELDS]
        const stored = await props.store.loadSecrets(currentId, secretFields)
        effectiveSecrets = mergeSecretsForTest(stored, secrets())
      } catch (error) {
        setErrors([error instanceof Error ? error.message : String(error)])
        return
      }
    }
    const workerFactory = props.createWorkerForDriver
    const result = await testConnection({
      driver,
      config: config(),
      secrets: effectiveSecrets,
      ssh: currentSshConfig(driver),
      createWorker: workerFactory
        ? () => {
            const w = workerFactory(driver.id)
            if (!w) throw new Error(`No worker configured for driver "${driver.id}"`)
            return w
          }
        : undefined,
      createSshTunnel: props.createSshTunnel,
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

    const ssh = currentSshConfig(driver)
    const saved: SavedConnection = {
      id: editingId() ?? crypto.randomUUID(),
      name: name().trim(),
      driverId: driver.id,
      config: config(),
      ...(ssh ? { ssh } : {}),
      ...(colour() ? { colour: colour() } : {}),
      ...(label().trim() ? { label: label().trim() } : {}),
      readOnly: readOnly(),
      confirmWrites: confirmWrites(),
    }

    try {
      await props.store.saveConnection(saved, secrets(), driver.secretFields ?? [])
      props.onConnectionsChange(await props.store.load())
      setEditingId(saved.id)
      // Update stored secret indicators and clear plain-text secret values from form state
      const nextStored = new Set(storedSecretFields())
      for (const [field, val] of Object.entries(secrets())) {
        if (val.length > 0) nextStored.add(field)
        else nextStored.delete(field)
      }
      setStoredSecretFields(nextStored)
      setSecrets({})
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    }
  }

  const formatTestResult = (res: ConnectionTestResult): string => {
    if (res.ok) return `Connected (${Math.round(res.durationMs)} ms)`
    return res.step ? `Failed at ${res.step}: ${res.message}` : `Failed: ${res.message}`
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
          gap: 4,
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "bold" }}>Connections</Text>
        <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
          <Button
            testId="new-connection-button"
            onClick={() => resetFormForDriver(selectedDriverId())}
            style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3 }}
          >
            <Text style={{ fontSize: 11 }}>New</Text>
          </Button>
          <Button
            testId="open-db-file-button"
            onClick={() => void handleOpenDatabaseFiles()}
            style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3 }}
          >
            <Text style={{ fontSize: 11 }}>Open file…</Text>
          </Button>
        </View>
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
              gap: 4,
            }}
          >
            <Button
              testId={`connect-connection-${conn.id}`}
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
            <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
              <Button
                testId={`edit-connection-${conn.id}`}
                onClick={() => void handleEditConnection(conn)}
                style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
              >
                <Text style={{ fontSize: 10 }}>Edit</Text>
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
          </View>
        )}
      </For>

      <Show when={formModel()}>
        <View
          testId="connection-form"
          style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 6 }}
        >
          <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <Text style={{ fontSize: 11 }}>Connection name *</Text>
            <input
              testId="connection-name-input"
              value={name()}
              placeholder="My database"
              onChange={(event) => setName(event.value ?? "")}
              style={INPUT_STYLE}
            />
          </View>

          <Select
            testId="driver-select"
            options={props.drivers.map((d) => ({ value: d.id, label: d.displayName }))}
            value={selectedDriverId()}
            onChange={(id) => {
              const drv = props.drivers.find((d) => d.id === id)
              setSelectedDriverId(id)
              if (drv && !editingId()) {
                setConfig(buildConnectionFormModel(drv).initialConfig)
              }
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
                  <Show
                    when={field.kind === "select" && field.options}
                    fallback={
                      <Show
                        when={field.kind === "boolean"}
                        fallback={
                          <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
                            <input
                              testId={`field-input-${field.name}`}
                              value={
                                field.isSecret
                                  ? secrets()[field.name] ?? ""
                                  : config()[field.name] ?? ""
                              }
                              placeholder={
                                field.isSecret && storedSecretFields().has(field.name)
                                  ? "Saved (leave blank to keep)"
                                  : field.placeholder ?? field.defaultValue ?? ""
                              }
                              onChange={(event) => {
                                const val = event.value ?? ""
                                if (field.isSecret) {
                                  setSecrets((prev) => {
                                    if (val === "" && storedSecretFields().has(field.name)) {
                                      const next = { ...prev }
                                      delete next[field.name]
                                      return next
                                    }
                                    return { ...prev, [field.name]: val }
                                  })
                                } else {
                                  setConfig((prev) => ({ ...prev, [field.name]: val }))
                                }
                              }}
                              style={{ ...INPUT_STYLE, flexGrow: 1 }}
                            />
                            <Show when={field.isSecret && storedSecretFields().has(field.name)}>
                              <Button
                                testId={`clear-secret-${field.name}`}
                                onClick={() => clearSecretField(field.name)}
                                style={{
                                  paddingLeft: 6,
                                  paddingRight: 6,
                                  paddingTop: 3,
                                  paddingBottom: 3,
                                }}
                              >
                                <Text style={{ fontSize: 11 }}>Clear</Text>
                              </Button>
                            </Show>
                            <Show when={field.kind === "file"}>
                              <Button
                                testId={`field-browse-${field.name}`}
                                onClick={() => void handleBrowseFieldFile(field.name)}
                                style={{
                                  paddingLeft: 6,
                                  paddingRight: 6,
                                  paddingTop: 3,
                                  paddingBottom: 3,
                                }}
                              >
                                <Text style={{ fontSize: 11 }}>Browse…</Text>
                              </Button>
                            </Show>
                          </View>
                        }
                      >
                        <Switch
                          testId={`field-switch-${field.name}`}
                          checked={(config()[field.name] ?? field.defaultValue) === "true"}
                          onChange={(checked) =>
                            setConfig((prev) => ({
                              ...prev,
                              [field.name]: checked ? "true" : "false",
                            }))
                          }
                          label={field.label}
                        />
                      </Show>
                    }
                  >
                    <Select
                      testId={`field-select-${field.name}`}
                      options={(field.options ?? []).map((opt) => ({ value: opt, label: opt }))}
                      value={config()[field.name] ?? field.defaultValue}
                      onChange={(val) => setConfig((prev) => ({ ...prev, [field.name]: val }))}
                    />
                  </Show>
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
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>SSH Host</Text>
                <input
                  testId="ssh-host-input"
                  value={sshHost()}
                  placeholder="bastion.example.com"
                  onChange={(event) => setSshHost(event.value ?? "")}
                  style={INPUT_STYLE}
                />
              </View>
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>SSH Port</Text>
                <input
                  testId="ssh-port-input"
                  value={sshPort()}
                  placeholder="22"
                  onChange={(event) => setSshPort(event.value ?? "")}
                  style={INPUT_STYLE}
                />
              </View>
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>SSH User</Text>
                <input
                  testId="ssh-user-input"
                  value={sshUser()}
                  placeholder="ubuntu"
                  onChange={(event) => setSshUser(event.value ?? "")}
                  style={INPUT_STYLE}
                />
              </View>
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>Identity File</Text>
                <input
                  testId="ssh-identity-input"
                  value={sshIdentityFile()}
                  placeholder="~/.ssh/id_ed25519"
                  onChange={(event) => setSshIdentityFile(event.value ?? "")}
                  style={INPUT_STYLE}
                />
              </View>
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>SSH Password</Text>
                <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
                  <input
                    testId="ssh-password-input"
                    value={secrets().sshPassword ?? ""}
                    placeholder={
                      storedSecretFields().has("sshPassword")
                        ? "Saved (leave blank to keep)"
                        : "Optional password"
                    }
                    onChange={(event) => {
                      const val = event.value ?? ""
                      setSecrets((prev) => {
                        if (val === "" && storedSecretFields().has("sshPassword")) {
                          const next = { ...prev }
                          delete next.sshPassword
                          return next
                        }
                        return { ...prev, sshPassword: val }
                      })
                    }}
                    style={{ ...INPUT_STYLE, flexGrow: 1 }}
                  />
                  <Show when={storedSecretFields().has("sshPassword")}>
                    <Button
                      testId="clear-secret-sshPassword"
                      onClick={() => clearSecretField("sshPassword")}
                      style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3 }}
                    >
                      <Text style={{ fontSize: 11 }}>Clear</Text>
                    </Button>
                  </Show>
                </View>
              </View>
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>Key Passphrase</Text>
                <View style={{ display: "flex", flexDirection: "row", gap: 4 }}>
                  <input
                    testId="ssh-passphrase-input"
                    value={secrets().sshPassphrase ?? ""}
                    placeholder={
                      storedSecretFields().has("sshPassphrase")
                        ? "Saved (leave blank to keep)"
                        : "Optional key passphrase"
                    }
                    onChange={(event) => {
                      const val = event.value ?? ""
                      setSecrets((prev) => {
                        if (val === "" && storedSecretFields().has("sshPassphrase")) {
                          const next = { ...prev }
                          delete next.sshPassphrase
                          return next
                        }
                        return { ...prev, sshPassphrase: val }
                      })
                    }}
                    style={{ ...INPUT_STYLE, flexGrow: 1 }}
                  />
                  <Show when={storedSecretFields().has("sshPassphrase")}>
                    <Button
                      testId="clear-secret-sshPassphrase"
                      onClick={() => clearSecretField("sshPassphrase")}
                      style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3 }}
                    >
                      <Text style={{ fontSize: 11 }}>Clear</Text>
                    </Button>
                  </Show>
                </View>
              </View>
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
              <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Text style={{ fontSize: 11 }}>Label</Text>
                <input
                  testId="label-input"
                  value={label()}
                  placeholder="PROD / STAGING"
                  onChange={(event) => setLabel(event.value ?? "")}
                  style={INPUT_STYLE}
                />
              </View>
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
              {formatTestResult(testResult()!)}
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
