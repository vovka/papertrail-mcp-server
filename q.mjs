// Compact log query helper: node q.mjs '<filter>' <startISO> <endISO> [limit]
// Keep the client's progress logging off stdout so results stay greppable.
console.log = (...a) => process.stderr.write(a.join(" ") + "\n");
console.warn = console.log;

const { default: SolarwindsClient } = await import("./src/solarwindsClient.js");

const [filter, start, end, limit] = process.argv.slice(2);
const client = new SolarwindsClient();

const res = await client.searchLogs(filter, {
  minTime: Math.floor(new Date(start).getTime() / 1000),
  maxTime: Math.floor(new Date(end).getTime() / 1000),
  limit: Number(limit || 200),
});

if (!res.success) {
  console.error("QUERY FAILED:", res.error);
  process.exit(1);
}

// SWO returns newest-first; read oldest-first for sequencing.
const events = [...res.events].sort((a, b) =>
  String(a.received_at).localeCompare(String(b.received_at)),
);

console.error(`# ${events.length} events for filter=${JSON.stringify(filter)}`);
for (const e of events) {
    // console.log is shimmed to stderr above, so write results directly.
  process.stdout.write(
    `${e.received_at} ${e.program} | ${String(e.message).slice(0, 400)}\n`,
  );
}
