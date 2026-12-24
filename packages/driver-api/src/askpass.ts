// The program that `ssh` starts to ask something (`SSH_ASKPASS`). It passes the question to the
// Rowhound that started `ssh`, waits for the answer there and prints it for `ssh`.
// A package runs this inside its own executable; see scripts/package.ts.
import { connect } from "node:net"

const socket = connect(process.env.ROWHOUND_ASKPASS ?? "")
let reply = ""
socket.setEncoding("utf8")
socket.on("connect", () => {
  const request = {
    token: process.env.ROWHOUND_ASKPASS_TOKEN,
    message: process.argv.slice(2).join(" "),
    hint: process.env.SSH_ASKPASS_PROMPT,
    sshPid: process.ppid,
  }
  socket.write(`${JSON.stringify(request)}\n`)
})
socket.on("data", (data) => {
  reply += data
})
socket.on("error", () => process.exit(1))
socket.on("end", () => {
  const { answer } = JSON.parse(reply || "{}")
  if (typeof answer !== "string") process.exit(1)
  process.stdout.write(`${answer}\n`, () => process.exit(0))
})
