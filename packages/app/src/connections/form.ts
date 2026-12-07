import type { Driver, FieldSpec } from "@rowhound/driver-api"
import type { SavedConnection } from "./store.ts"

export type ConnectionFormTab = "General" | "SSH" | "Options"

export interface ConnectionFormField extends FieldSpec {
  isSecret: boolean
}

export interface ConnectionFormModel {
  driverId: string
  driverName: string
  fields: ConnectionFormField[]
  supportsSsh: boolean
  tabs: ConnectionFormTab[]
  initialConfig: Record<string, string>
}

export function buildConnectionFormModel(
  driver: Driver,
  existing?: SavedConnection,
): ConnectionFormModel {
  const secretSet = new Set(driver.secretFields ?? [])
  const fields: ConnectionFormField[] = driver.connectionFields.map((field) => ({
    ...field,
    isSecret: secretSet.has(field.name) || field.kind === "password",
  }))

  const supportsSsh = Boolean(driver.network)
  const tabs: ConnectionFormTab[] = supportsSsh
    ? ["General", "SSH", "Options"]
    : ["General", "Options"]

  const initialConfig: Record<string, string> = {}
  for (const field of fields) {
    if (existing?.config[field.name] !== undefined) {
      initialConfig[field.name] = existing.config[field.name]!
    } else if (field.defaultValue !== undefined) {
      initialConfig[field.name] = field.defaultValue
    }
  }

  return {
    driverId: driver.id,
    driverName: driver.displayName,
    fields,
    supportsSsh,
    tabs,
    initialConfig,
  }
}

export function validateConnectionForm(
  driver: Driver,
  input: { name: string; config: Record<string, string>; sshEnabled?: boolean; sshHost?: string },
): string[] {
  const errors: string[] = []
  if (!input.name.trim()) {
    errors.push("Connection name is required")
  }
  for (const field of driver.connectionFields) {
    if (field.required && !(input.config[field.name]?.trim())) {
      errors.push(`${field.label} is required`)
    }
  }
  if (driver.network && input.sshEnabled && !(input.sshHost?.trim())) {
    errors.push("SSH host is required when SSH tunnel is enabled")
  }
  return errors
}
