import { serveSharedDriver } from "@rowhound/driver-api"
import { duckdbDriver } from "./index.ts"

serveSharedDriver(duckdbDriver)
