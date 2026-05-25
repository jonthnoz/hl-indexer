// Lifecycle skeleton. Express app and the real shutdown drain land
// in subsequent commits.

const startedAt = new Date().toISOString();
console.log(JSON.stringify({ level: "info", msg: "api started", at: startedAt }));

let shuttingDown = false;
const handleSignal = (sig: NodeJS.Signals): void => {
  if (shuttingDown) {
    console.log(JSON.stringify({ level: "info", msg: "shutdown signal received again, ignoring", sig }));
    return;
  }
  shuttingDown = true;
  console.log(JSON.stringify({ level: "info", msg: "api shutting down", sig }));
  process.exit(0);
};

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);
