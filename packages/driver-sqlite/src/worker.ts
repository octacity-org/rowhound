import { serveDriver } from "@rowhound/driver-api"
import { sqliteDriver } from "./index.ts"

serveDriver(sqliteDriver)
