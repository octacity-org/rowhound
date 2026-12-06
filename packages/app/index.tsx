import { render } from "@solo/solid"
import { AppShell } from "./src/shell/AppShell"

render(() => <AppShell />, {
  appId: "org.octacity.rowhound",
  title: "Rowhound",
  width: 1200,
  height: 800,
})
