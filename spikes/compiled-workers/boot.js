// On macOS, Solo runs the app in a Worker, so database Workers are nested. Does the same here.
const app = new Worker(new URL("./dist/checks.js", import.meta.url))
app.addEventListener("message", (event) => process.exit(event.data))
app.addEventListener("error", (event) => {
  console.error(event.message)
  process.exit(1)
})
