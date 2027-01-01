import { toDriverError, type DriverConnection, type DriverSession } from "@rowhound/driver-api"
import { zovaCall, type ZovaCall } from "@rowhound/driver-zova"

/** Calls Zova's own features, each on the kind of session that it needs. */
export interface ZovaClient {
  /** The path of the database. */
  readonly path: string
  /** Whether the connection may change the database. */
  readonly canWrite: boolean
  /** On the session that the sidebar reads with. */
  readonly read: ZovaCall
  /** On a session of its own. */
  readonly write: ZovaCall
  /** While no other session of this connection is open. */
  readonly alone: ZovaCall
  /** Runs several calls on one session of their own. */
  session<T>(
    run: (call: ZovaCall, signal: AbortSignal) => Promise<T>,
    options?: { readOnly?: boolean; signal?: AbortSignal },
  ): Promise<T>
}

const callOn = (session: DriverSession) => zovaCall((name, text) => session.extra(name, text))

export function createZovaClient(options: {
  connection: DriverConnection
  path: string
  canWrite: boolean
  /** Closes the tabs' sessions while `run` has the database to itself. */
  alone: <T>(run: (session: DriverSession) => Promise<T>) => Promise<T>
}): ZovaClient {
  const { connection, path, canWrite, alone } = options
  const session: ZovaClient["session"] = (run, control) =>
    connection.withSession((own, signal) => run(callOn(own), signal), control)
  return {
    path,
    canWrite,
    read: async (tool, args) => callOn(await connection.metadata())(tool, args),
    write: (tool, args) => session((call) => call(tool, args)),
    alone: (tool, args) => alone((own) => callOn(own)(tool, args)),
    session,
  }
}

export const errorText = (error: unknown) => toDriverError(error).message
