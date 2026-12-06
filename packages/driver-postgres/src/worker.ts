import { serveDriver } from "@rowhound/driver-api"
import { postgresDriver } from "./index.ts"

serveDriver(postgresDriver)
